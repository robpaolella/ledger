import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feeBalance, parseReceiptText } from '../src/services/receiptParser.js';

// Intent (recut of the receipt reader fixes): a fee printed below the receipt's subtotal is a line of the bill
// that the subtotal does not include; pictures of one long receipt repeat their joining lines, which count
// once; and the vision model is asked again only when the lines really fall short. Runs the real routes,
// real reader and a stand-in model service on a scratch database; data/ is never opened.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipt-reader-fees-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipt-reader-fees-secret';

const FIX = path.join(__dirname, 'fixtures/receipts');
const fixture = (name: string) => fs.readFileSync(path.join(FIX, name));

let sqlite: Database.Database;
let server: Server;
let ollama: Server;
let base = '';
let waitForReads: () => Promise<void>;
let readReceiptNow: typeof import('../src/services/receiptReader.js').readReceipt;
const tokens: Record<string, string> = {};

type Reply = { status: number; content?: string };
type Ask = { messages: { content: string; images?: string[] }[] };
let replies: ((body: Ask) => Reply)[] = [];
let sentPictures: string[] = [];
const asked: Ask[] = [];

interface Read {
  id: number;
  readError: string | null;
  items: { description: string; amount: number; afterSubtotal: boolean }[];
  asked: number;
}

async function call(who: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: { data?: { receipts: { id: number }[] } } }> {
  const res = await fetch(base + url, {
    method,
    headers: { Authorization: `Bearer ${tokens[who]}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as { data?: { receipts: { id: number }[] } } };
}

async function upload(files: { name: string; data: Buffer }[], fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const f of files) form.append('files', new Blob([new Uint8Array(f.data)]), f.name);
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const res = await fetch(base + '/api/receipts', { method: 'POST', headers: { Authorization: `Bearer ${tokens.editor}` }, body: form });
  return (await res.json()) as { data: { receipts: { id: number }[] } };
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

const visionRequests = () => asked.filter((b) => b.messages[1]?.images?.length).length;

function stored(id: number): Omit<Read, 'asked'> {
  const items = sqlite.prepare('SELECT description, amount, after_subtotal AS afterSubtotal FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(id) as { description: string; amount: number; afterSubtotal: number }[];
  const { readError } = sqlite.prepare('SELECT read_error AS readError FROM receipts WHERE id = ?').get(id) as { readError: string | null };
  return { id, readError, items: items.map((i) => ({ ...i, afterSubtotal: i.afterSubtotal === 1 })) };
}

/** Read one receipt whose pictures print the given texts (one per picture, combined into one receipt in page order), with the model's replies for the second read. */
async function readAs(seed: number, text: string | string[], modelReplies: typeof replies = []): Promise<Read> {
  const texts = Array.isArray(text) ? text : [text];
  const pictures = await Promise.all(texts.map(async (_, k) => ({ name: `fees${seed}-${k}.png`, data: await sharp(fixture('target-clean.png')).extend({ top: 40 + seed + 7 * k, background: '#ffffff' }).png().toBuffer() })));
  // What the reader sends the model for each picture, so a reply can be keyed to a picture whatever order the reader asks in.
  sentPictures = await Promise.all(pictures.map(async (p) => (await sharp(p.data).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()).toString('base64')));
  const up = await upload(pictures, texts.length > 1 ? { combine: 'true' } : {});
  const id = up.data.receipts[0].id;
  await waitForReads();
  replies = modelReplies;
  const before = visionRequests();
  let page = 0;
  await readReceiptNow(sqlite, id, { ocr: async () => texts[page++] });
  return { ...stored(id), asked: visionRequests() - before };
}

const lines = (...l: string[]) => l.join('\n');
const amounts = (r: Read) => r.items.map((i) => i.amount);
const withPosition = (r: Read) => r.items.map((i) => [i.amount, i.afterSubtotal]);
const named = (r: Read) => r.items.map((i) => [i.description, i.amount]);
const pictureOf = (body: Ask) => body.messages[1].images![0];
const items = (...list: [string, number][]) => ({ status: 200, content: JSON.stringify({ items: list.map(([description, amount]) => ({ description, amount })) }) });

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  const { runMigrations } = await import('../src/db/migrate.js');
  runMigrations(sqlite);
  ({ receiptQueueIdle: waitForReads, readReceipt: readReceiptNow } = await import('../src/services/receiptReader.js'));
  const { setConfig } = await import('../src/services/appConfig.js');
  const { authenticate } = await import('../src/middleware/auth.js');
  const { getJwtSecret } = await import('../src/utils/jwt.js');

  const addUser = sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES (?, 'x', ?, ?)");
  const grant = sqlite.prepare('INSERT INTO user_permissions (user_id, permission, granted) VALUES (?, ?, 1)');
  for (const [name, role, perms] of [['editor', 'member', ['transactions.edit']], ['admin', 'admin', []]] as [string, string, string[]][]) {
    const userId = Number(addUser.run(name, name, role).lastInsertRowid);
    for (const p of perms) grant.run(userId, p);
    tokens[name] = jwt.sign({ userId, username: name, displayName: name, role }, getJwtSecret(), { expiresIn: '1h' });
  }

  const app = express();
  app.use(express.json());
  app.use('/api', authenticate);
  app.use('/api/receipts', (await import('../src/routes/receipts.js')).default);
  app.use((await import('../src/middleware/errorHandler.js')).errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  ollama = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/status') { res.end(JSON.stringify({ cloud: { disabled: true, source: 'env' } })); return; }
    if (req.method === 'GET' && req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'qwen2.5vl:7b', model: 'qwen2.5vl:7b' }] })); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw) as Ask;
      asked.push(body);
      const reply = (replies.shift() ?? ((): Reply => ({ status: 500 })))(body);
      res.statusCode = reply.status;
      res.end(JSON.stringify({ message: { content: reply.content ?? '' } }));
    });
  }).listen(0);
  await new Promise((r) => ollama.once('listening', r));
  setConfig(sqlite, 'llm.base_url', `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
  expect((await call('admin', 'PUT', '/api/receipts/reader', { visionModel: 'qwen2.5vl:7b' })).status).toBe(200);
});

afterAll(async () => {
  server?.close();
  ollama?.close();
  const { stopOcrWorker } = await import('../src/services/receiptReader.js');
  stopOcrWorker();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('a fee printed below the subtotal', () => {
  it('is kept as a line marked below the subtotal, and a complete bill reads without a missing-lines warning', async () => {
    replies = [() => ({ status: 200, content: '{"results":[]}' })];
    const up = await upload([{ name: 'fee.pdf', data: textPdf(['FEE MART', '12/18/2026 09:10 AM', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 29.00', 'VISA ****4242 29.00'])}]);
    await waitForReads();
    const r = stored(up.data.receipts[0].id);
    expect(r.readError).toBeNull();
    expect(r.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, true]]);
  });

  it('on a photo, does not ask the model when fees on both sides of the subtotal complete the bill, and asks when the lines really fall $4 short', async () => {
    // 20 + 1 above the subtotal make 21, and the 4 below it is on the bill only.
    const both = await readAs(1, lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 1.00', 'SUBTOTAL 21.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 27.00', 'VISA ****4242 27.00'));
    expect(amounts(both)).toEqual([5, 15, 1, 4]);
    expect(both.readError).toBeNull();
    expect(both.asked).toBe(0);
    // The lines read are $4 short of the $24 subtotal, and the $4 fee below it must not hide that.
    const short = await readAs(2, lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'));
    expect(short.asked).toBeGreaterThan(0);
    expect(short.readError).toMatch(/may be missing/);
  });

  it('is below the subtotal when the subtotal ends one picture and the fee starts the next', async () => {
    const whole = await readAs(3, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 1.00', 'SUBTOTAL 21.00'), lines('SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 27.00', 'VISA ****4242 27.00')]);
    expect(withPosition(whole)).toEqual([[5, false], [15, false], [1, false], [4, true]]);
    expect(whole.readError).toBeNull();
    expect(whole.asked).toBe(0);
    const short = await readAs(4, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00')]);
    expect(short.asked).toBeGreaterThan(0);
    expect(short.readError).toMatch(/may be missing/);
  });

  it('is recovered from the picture that printed it when the model finds it, once, below the subtotal', async () => {
    const recovered = await readAs(7, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00'), lines('TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')],
      [() => items(['SERVICE FEE', 4])]);
    expect(withPosition(recovered)).toEqual([[5, false], [15, false], [4, true]]);
    expect(recovered.readError).toBeNull();
    expect(recovered.asked).toBe(1);
  });

  it('is found by the model on a picture that repeats only SUBTOTAL and TAX, while the card slip never becomes items', async () => {
    const pictures: string[] = [];
    const ask = (...list: [string, number][]) => (body: Ask) => { pictures.push(pictureOf(body)); return items(...list); };
    const repeatOnly = await readAs(1100, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'TAX 2.00'), lines('SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')],
      [ask(), ask(['SERVICE FEE', 4])]);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(repeatOnly.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, true]]);
    expect(repeatOnly.readError).toBeNull();
  });

  it('keeps a different fee of the same price as the repeated one, whichever order the model lists them in', async () => {
    for (const order of [[['SERVICE FEE', 4], ['DELIVERY FEE', 4]], [['DELIVERY FEE', 4], ['SERVICE FEE', 4]]] as [string, number][][]) {
      const two = await readAs(order[0][0] === 'SERVICE FEE' ? 100 : 200, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00')],
        [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 30, items: order.map(([description, amount]) => ({ description, amount })) }) })]);
      expect(two.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, false], ['DELIVERY FEE', 4, true]]);
      expect(two.readError).toBeNull();
    }
  });

  it('is asked for when a printed total leaves the bill $4 short of lines, tax and a subtotal that look complete, and the new fee is stored once below the subtotal', async () => {
    const pictures: string[] = [];
    const lateFee = await readAs(400, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00')],
      [(body) => { pictures.push(pictureOf(body)); return items(); }, (body) => { pictures.push(pictureOf(body)); return items(['SERVICE FEE', 4], ['DELIVERY FEE', 4]); }]);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(lateFee.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['DEODORANT', 5, false], ['GROCERIES BAG', 15, false], ['SERVICE FEE', 4, false], ['DELIVERY FEE', 4, true]]);
    expect(lateFee.readError).toBeNull();
  });
});

describe('pictures of one long receipt that repeat their joining lines', () => {
  it('count a repeated fee and subtotal once, and keep two separate fees when only one line is shared', async () => {
    const overlap = await readAs(5, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')]);
    expect(withPosition(overlap)).toEqual([[5, false], [15, false], [4, false]]);
    expect(overlap.readError).toBeNull();
    expect(overlap.asked).toBe(0);
    const two = await readAs(6, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00'), lines('SERVICE FEE 4.00', 'SUBTOTAL 28.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00')]);
    expect(amounts(two)).toEqual([5, 15, 4, 4]);
    expect(two.readError).toBeNull();
  });

  it('count lines the model read again on the second picture once', async () => {
    const recovered = await readAs(8, [lines('FEE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 26, items: [{ description: 'SERVICE FEE', amount: 4 }] }) })]);
    expect(recovered.asked).toBe(2);
    expect(withPosition(recovered)).toEqual([[5, false], [15, false], [4, false]]);
    expect(recovered.readError).toBeNull();
  });

  it('do not treat a subtotal or item count that fits the repeated lines as proof they were bought twice', async () => {
    // Two purchases of the same two items across a join would fit a $40 subtotal and a count of four, but so does an unread item.
    const separate = await readAs(9, [lines('FEE MART', 'MILK 5.00', 'CHEESE 15.00'), lines('MILK 5.00', 'CHEESE 15.00', 'SUBTOTAL 40.00', 'TAX 2.00', 'TOTAL 42.00', 'ITEMS SOLD: 4', 'VISA ****4242 42.00')]);
    expect(named(separate)).toEqual([['MILK', 5], ['CHEESE', 15]]);
    expect(separate.readError).toMatch(/may be missing/);
    const ambiguous = await readAs(300, [lines('FEE MART', 'MILK 5.00', 'BREAD 3.00'), lines('MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00')]);
    expect(named(ambiguous)).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(ambiguous.readError).toMatch(/may be missing/);
  });

  it('recover the two unread $4 items the model finds beside the repeats', async () => {
    const pictures: string[] = [];
    const found = await readAs(500, [lines('FEE MART', 'MILK 5.00', 'BREAD 3.00'), lines('MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00')],
      [(body) => { pictures.push(pictureOf(body)); return items(['MILK', 5], ['BREAD', 3]); },
        (body) => { pictures.push(pictureOf(body)); return items(['MILK', 5], ['BREAD', 3], ['BATTERIES', 4], ['TAPE', 4]); }]);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(named(found)).toEqual([['MILK', 5], ['BREAD', 3], ['BATTERIES', 4], ['TAPE', 4]]);
    expect(found.readError).toBeNull();
  });

  it('leave the receipt short when the model only rewords the repeats, or two rewordings could each be the repeat', async () => {
    const pictures: string[] = [];
    const ask = (...list: [string, number][]) => (body: Ask) => { pictures.push(pictureOf(body)); return items(...list); };
    const renamed = await readAs(600, [lines('FEE MART', 'MILK 5.00', 'BREAD 3.00'), lines('MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 16.00', 'TAX 2.00', 'TOTAL 18.00', 'ITEMS SOLD: 4', 'VISA ****4242 18.00')],
      [ask(['MILK', 5], ['BREAD', 3]), ask(['WHOLE MILK', 5], ['WHITE BREAD', 3])]);
    expect(pictures).toHaveLength(2);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(named(renamed)).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(renamed.readError).toMatch(/may be missing/);
    // The $13 subtotal is what either rewording would balance, so keeping one would clear the warning.
    const competing = await readAs(900, [lines('FEE MART', 'MILK 5.00', 'BREAD 3.00'), lines('MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 13.00', 'TAX 2.00', 'TOTAL 15.00', 'VISA ****4242 15.00')],
      [ask(['MILK', 5], ['BREAD', 3]), ask(['WHOLE MILK', 5], ['OAT MILK', 5], ['BREAD', 3])]);
    expect(pictures).toHaveLength(4);
    expect(named(competing)).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(competing.readError).toMatch(/may be missing/);
  });

  it('keep a real purchase that shares a word and price with an exact repeat, whichever order the model lists them in', async () => {
    for (const [seed, order] of [[700, ['BABY FOOD', 'DOG FOOD', 'BREAD']], [800, ['DOG FOOD', 'BABY FOOD', 'BREAD']]] as const) {
      const pictures: string[] = [];
      const food = await readAs(seed, [lines('FEE MART', 'DOG FOOD 5.00', 'BREAD 3.00'), lines('DOG FOOD 5.00', 'BREAD 3.00', 'SUBTOTAL 13.00', 'TAX 2.00', 'TOTAL 15.00', 'VISA ****4242 15.00')],
        [(body) => { pictures.push(pictureOf(body)); return items(['DOG FOOD', 5], ['BREAD', 3]); },
          (body) => { pictures.push(pictureOf(body)); return items(...order.map((d): [string, number] => [d, d === 'BREAD' ? 3 : 5])); }]);
      expect(pictures).toHaveLength(2);
      expect(pictures[0]).not.toBe(pictures[1]);
      expect(named(food)).toEqual([['DOG FOOD', 5], ['BREAD', 3], ['BABY FOOD', 5]]);
      expect(food.readError).toBeNull();
    }
  });

  it('keep the total boundary when a last picture repeats TOTAL and the card line, so the card slip never becomes items', async () => {
    const slip = await readAs(1000, [lines('SLIP MART', 'MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 8.00', 'TAX 0.50', 'TOTAL 8.50', 'VISA ****4242 8.50'),
      lines('TOTAL 8.50', 'VISA ****4242 8.50', 'APPROVED 8.50', 'AUTH CODE 123456', 'TERMINAL 00012 CHIP READ 8.50', 'CUSTOMER COPY 4.00')]);
    expect(named(slip)).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(slip.readError).toBeNull();
    expect(slip.asked).toBe(0);
    // The repeated lines print the amount again as approval and terminal figures, which the reader treats as a possible second payment and so keeps no card details: that stays as it was.
    const plain = await readAs(1001, [lines('SLIP MART', 'MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 8.00', 'TAX 0.50', 'TOTAL 8.50', 'VISA ****4242 8.50'),
      lines('TOTAL 8.50', 'VISA ****4242 8.50', 'APPROVED', 'AUTH CODE 123456', 'TERMINAL 00012', 'CUSTOMER COPY')]);
    expect(named(plain)).toEqual([['MILK', 5], ['BREAD', 3]]);
    expect(plain.readError).toBeNull();
    expect(sqlite.prepare('SELECT card_charge AS cardCharge, card_last_four AS cardLastFour FROM receipts WHERE id = ?').get(plain.id)).toEqual({ cardCharge: 8.5, cardLastFour: '4242' });
    expect(plain.asked).toBe(0);
  });

  it('are asked when they only repeat lines but the receipt falls short, and the new line is kept', async () => {
    const asks: number[] = [];
    const pictures: string[] = [];
    const short = await readAs(20, [lines('FEE MART', 'MILK 5.00', 'BREAD 3.00'), lines('MILK 5.00', 'BREAD 3.00', 'SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00')],
      [(body) => { asks.push(1); pictures.push(pictureOf(body)); expect(body.messages[1].images).toHaveLength(1); return items(['MILK', 5], ['BREAD', 3]); },
        (body) => { asks.push(2); pictures.push(pictureOf(body)); expect(body.messages[1].images).toHaveLength(1); return items(['MILK', 5], ['BREAD', 3], ['PAPER TOWELS', 12]); }]);
    expect(asks).toEqual([1, 2]);
    expect(pictures[0]).not.toBe(pictures[1]);
    expect(named(short)).toEqual([['MILK', 5], ['BREAD', 3], ['PAPER TOWELS', 12]]);
    expect(short.readError).toBeNull();
  });
});

// Independent review of the fee rows below the subtotal: each input below was stored wrongly before the parser fix.
describe('fee rows below the subtotal, read from the receipt text', () => {
  const read = (...rows: string[]) => {
    const r = parseReceiptText(lines(...rows));
    return { subtotal: r.subtotal, tax: r.tax, total: r.total, items: r.items.map((i) => [i.description, i.amount, i.afterSubtotal ?? false]) };
  };

  it('never stores a tax row that mentions a fee as a second, fee line', () => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE TAX 2.00', 'TOTAL 22.00')).toEqual({ subtotal: 20, tax: 2, total: 22, items: [['MILK', 20, false]] });
  });

  const reductions = ['SERVICE FEE WAIVING', 'SERVICE FEE COMP', 'SERVICE FEE REDUCTION', 'SERVICE FEE REDUCED', 'LESS SERVICE FEE', 'SERVICE FEE REMOVED', 'SERVICE FEE RETURNED', 'SERVICE FEE MARKDOWN', 'SERVICE FEE RECREDIT'];
  const genuine = ['FUEL ADJUSTMENT FEE', 'DAMAGE WAIVER FEE', 'REVERSAL FEE', 'CREDIT CARD SURCHARGE', 'CREDIT CARD FEE', 'DROP OFF FEE', 'CANCELLATION FEE', 'NON-REFUNDABLE DEPOSIT FEE', 'SMALL ORDER FEE', 'SERVICE CHARGE'];

  it.each(reductions)('never stores the reduction row %s as a fee, whether or not the total reflects it', (label) => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', `${label} 3.00`, 'TOTAL 23.00').items).toEqual([['MILK', 20, false]]);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', `${label} 3.00`, 'TOTAL 17.00').items).toEqual([['MILK', 20, false]]);
  });

  it.each(genuine)('keeps the genuine fee %s when the total adds up', (label) => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', `${label} 3.00`, 'TOTAL 23.00').items).toEqual([['MILK', 20, false], [label, 3, true]]);
  });

  it('stores no fee when the receipt total does not add up to subtotal, tax, tip and the fee', () => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 3.00', 'TAX 2.00', 'TOTAL 30.00').items).toEqual([['MILK', 20, false]]);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 3.00', 'TAX 2.00', 'TOTAL 25.00').items).toEqual([['MILK', 20, false], ['SERVICE FEE', 3, true]]);
  });

  it('keeps a CARD PROCESSING FEE below the subtotal, and still keeps card payment rows out', () => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'CARD PROCESSING FEE 4.00', 'TAX 2.00', 'TOTAL 26.00')).toEqual({ subtotal: 20, tax: 2, total: 26, items: [['MILK', 20, false], ['CARD PROCESSING FEE', 4, true]] });
    for (const payment of ['CARD PAYMENT 26.00', 'CARD 26.00', 'PAYMENT 26.00', 'VISA ****4242 26.00']) {
      expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 26.00', payment).items).toEqual([['MILK', 20, false]]);
      expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', payment, 'TOTAL 26.00').items).toEqual([['MILK', 20, false], ['SERVICE FEE', 4, true]]);
    }
  });

  it('keeps a fee below a subtotal that is printed after the total, and stops at the tender', () => {
    expect(read('MILK 20.00', 'TOTAL 26.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'VISA ****4242 26.00')).toEqual({ subtotal: 20, tax: 2, total: 26, items: [['MILK', 20, false], ['SERVICE FEE', 4, true]] });
  });

  it('never stores a discount, credit or waived fee that names a fee as a positive charge', () => {
    const reductions = ['DISCOUNT', 'DISCOUNTED', 'WAIVED', 'WAIVER', 'FEE WAIVES', 'CREDIT', 'CREDITED', 'CREDITS', 'COUPON', 'SAVINGS', 'REFUND', 'REFUNDED', 'REFUNDS', 'REIMBURSED', 'REBATE', 'REVERSED', 'REVERSAL', 'VOIDED', 'CANCELED', 'CANCELLED', 'COMPED', 'FORGIVEN', 'ADJUSTMENT', 'DEDUCTED', 'NO CHARGE', 'FREE', '10% OFF', '$1 OFF', 'TAKEN OFF'];
    for (const row of [...reductions.map((w) => `SERVICE FEE ${w} 2.00`), 'CREDIT CARD FEE CREDIT 2.00', 'CREDIT CARD FEE WAIVED 2.00', 'DROP OFF FEE REFUNDED 2.00', 'WAIVER OF DELIVERY FEE 2.00', 'REFUNDED CARD SURCHARGE 2.00']) {
      expect(read('MILK 20.00', 'SUBTOTAL 20.00', row, 'TAX 2.00', 'TOTAL 20.00')).toEqual({ subtotal: 20, tax: 2, total: 20, items: [['MILK', 20, false]] });
    }
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE DISCOUNT 2.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00').items).toEqual([['MILK', 20, false], ['SERVICE FEE', 4, true]]);
  });

  it('keeps fees whose names hold a reduction word: CREDIT CARD SURCHARGE, CREDIT CARD FEE, DROP OFF FEE', () => {
    for (const row of ['CREDIT CARD SURCHARGE', 'CREDIT CARD FEE', 'DROP OFF FEE', 'BAG FEE', 'SERVICE CHARGE']) {
      expect(read('MILK 20.00', 'SUBTOTAL 20.00', `${row} 3.00`, 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00')).toEqual({ subtotal: 20, tax: 2, total: 25, items: [['MILK', 20, false], [row, 3, true]] });
    }
  });

  it('keeps fees whose names share a stem with a reduction word', () => {
    for (const row of ['CANCELLATION FEE', 'REMOVAL FEE', 'RETURN FEE', 'RESTOCKING FEE', 'REFUNDABLE DEPOSIT FEE', 'COMPLIANCE FEE', 'LATE FEE', 'PROCESSING FEE', 'FREIGHT SURCHARGE', 'CREDIT CARD FEE', 'DROP OFF FEE', 'CARD PROCESSING FEE']) {
      expect(read('MILK 20.00', 'SUBTOTAL 20.00', `${row} 3.00`, 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00').items).toEqual([['MILK', 20, false], [row, 3, true]]);
    }
  });

  it('counts a fee once when it is restated after the tender, wherever the total is printed', () => {
    const fee = [['MILK', 20, false], ['SERVICE FEE', 4, true]];
    expect(read('MILK 20.00', 'TOTAL 26.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'VISA ****4242 26.00', 'SERVICE FEE 4.00').items).toEqual(fee);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00', 'SERVICE FEE 4.00').items).toEqual(fee);
    expect(read('MILK 20.00', 'TOTAL 26.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'CASH 30.00', 'SERVICE FEE 4.00').items).toEqual(fee);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00', 'SERVICE FEE 4.00').items).toEqual([['MILK', 20, false]]);
  });

  it('keeps tax, tip and two real fees apart from the fee scan', () => {
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 1.00', 'DELIVERY FEE 3.00', 'SALES TAX 2.00', 'TIP 3.00', 'TOTAL 29.00', 'VISA ****4242 29.00'))
      .toEqual({ subtotal: 20, tax: 2, total: 29, items: [['MILK', 20, false], ['SERVICE FEE', 1, true], ['DELIVERY FEE', 3, true]] });
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'FEE TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00').items).toEqual([['MILK', 20, false]]);
  });

  it.each([['CREDIT CARD SURCHARGE', 0], ['CREDIT CARD FEE', 1], ['DROP OFF FEE', 2]])('reads %s through the reader, on one picture and on a later one the model recovers', async (row, k) => {
    const one = await readAs(2200 + k, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', `${row} 3.00`, 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00'));
    expect(one.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['MILK', 20, false], [row, 3, true]]);
    expect(one.readError).toBeNull();
    expect(one.asked).toBe(0);
    const later = await readAs(2300 + k, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00')], [() => items([row, 3])]);
    expect(later.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['MILK', 20, false], [row, 3, true]]);
    expect(later.readError).toBeNull();
  });

  it.each([['SERVICE FEE WAIVER', 0], ['DELIVERY FEE REFUNDED', 1], ['SERVICE FEE CREDIT', 2], ['FEE WAIVED', 3]])('does not store a model-read %s on a later picture as a fee', async (row, k) => {
    const picture = await readAs(2400 + k, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00')], [() => items([row, 2])]);
    expect(picture.items.map((i) => i.afterSubtotal)).not.toContain(true);
  });

  it.each([['SERVICE FEE WAIVER', 0], ['DELIVERY FEE REFUNDED', 1]])('reads a bill with a %s row through the reader without inventing a charge, and still warns when the total is unexplained', async (row, k) => {
    const bill = await readAs(2500 + k, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', `${row} 2.00`, 'TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00'));
    expect(bill.items.map((i) => [i.description, i.amount, i.afterSubtotal])).toEqual([['MILK', 20, false]]);
    expect(bill.readError).toBeNull();
    const unexplained = await readAs(2600 + k, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', `${row} 2.00`, 'TAX 2.00', 'TOTAL 20.00', 'VISA ****4242 20.00'));
    expect(unexplained.items.map((i) => i.amount)).toEqual([20]);
    expect(unexplained.readError).toMatch(/may be missing/);
  });

  it('stores no fee when no total is printed or derivable, and says so', () => {
    for (const row of ['SERVICE FEE 4.00', 'DISCOUNT ON SERVICE FEE 2.00', 'FREE DELIVERY FEE 2.00']) {
      const r = parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', row, 'TAX 2.00'));
      expect(r.items.map((i) => i.description)).toEqual(['MILK']);
      expect(r.feesWithheld).toBe(true);
    }
    expect(parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'CASH 30.00', 'CHANGE 4.00')).feesWithheld).toBe(true);
  });

  it('accepts a fee with the tip inside the total, and with the tip after a total only when the card charge or a GRAND TOTAL corroborates it', () => {
    const kept = [['MILK', 20, false], ['SERVICE FEE', 4, true]];
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 29.00').items).toEqual(kept);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 29.00').items).toEqual(kept);
    expect(read('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'VISA ****4242 29.00').items).toEqual(kept);
    // Neighbouring controls: no corroboration, or one that does not fit, leaves the fee out and flagged.
    for (const rows of [['TOTAL 26.00', 'TIP 3.00'], ['TOTAL 26.00', 'TIP 3.00', 'VISA ****4242 26.00'], ['TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 30.00'], ['TIP 3.00', 'TOTAL 27.00']]) {
      const r = parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', ...rows));
      expect(r.items.map((i) => i.description)).toEqual(['MILK']);
      expect(r.feesWithheld).toBe(true);
    }
  });

  it.each([
    ['DELIVERY FEE - DOORDASH 3.00', ['TAX 2.00', 'TOTAL 25.00']],
    ['DELIVERY FEE - DOORDASH 3.00', ['TAX 2.00']],
    ['DELIVERY FEE - DOORDASH 3.00', ['TOTAL 23.00']],
    ['DELIVERY FEE - DOORDASH 3.00', []],
    ['ENVIRONMENTAL FEE CA 3.00', []],
  ])('flags a fee whose label carries a trailing name or region: %s with %j', (row, rest) => {
    const r = parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', row, ...rest));
    expect(r.items.map((i) => i.description)).toEqual(['MILK']);
    expect(r.feesWithheld).toBe(true);
  });

  // One evidence rule: the balance owed below the subtotal is total - subtotal - tax, less the tip unless every printed payment figure says the tip is on top of TOTAL.
  // Rows are the reviewer's probe bills (subtotal 20 above each); a kept fee must equal the balance, and a fee-like row that is left out is flagged unless the totals account for it.
  it.each([
    ['ENVIRONMENTAL FEE CA 3, no tax, total 23', ['ENVIRONMENTAL FEE CA 3.00', 'TOTAL 23.00'], [], true],
    ['DELIVERY FEE - DOORDASH 3, tax 2, no total', ['DELIVERY FEE - DOORDASH 3.00', 'TAX 2.00', 'CASH 30.00'], [], true],
    ['DELIVERY FEE - DOORDASH 3, tax 2, total 25', ['DELIVERY FEE - DOORDASH 3.00', 'TAX 2.00', 'TOTAL 25.00'], [], true],
    ['BAG FEE X2 0.20, total 20.20', ['BAG FEE X2 0.20', 'TOTAL 20.20'], [], true],
    ['trailing fee 3 with a waiver 1 and an unexplained balance of 2', ['ENVIRONMENTAL FEE CA 3.00', 'SERVICE FEE WAIVER 1.00', 'TOTAL 22.00'], [], true],
    ['ENVIRONMENTAL FEE CA 3, total 23.05', ['ENVIRONMENTAL FEE CA 3.00', 'TOTAL 23.05'], [], true],
    ['SERVICE FEE 2 and ENVIRONMENTAL FEE CA 3, total 25', ['SERVICE FEE 2.00', 'ENVIRONMENTAL FEE CA 3.00', 'TOTAL 25.00'], [], true],
    ['ENVIRONMENTAL FEE CA 3 with a tip of 2 inside total 25', ['ENVIRONMENTAL FEE CA 3.00', 'TIP 2.00', 'TOTAL 25.00'], [], true],
    ['a waiver the total reflects, no tax', ['SERVICE FEE WAIVER 2.00', 'TOTAL 18.00'], [], false],
    ['a waiver the total reflects, tax 2', ['SERVICE FEE WAIVER 2.00', 'TAX 2.00', 'TOTAL 22.00'], [], false],
    ['SERVICE FEE 4, tax 2, tip 3 printed after TOTAL 26, card 29', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'VISA ****4242 29.00'], ['SERVICE FEE'], false],
    ['the same with a GRAND TOTAL 29 and card 29', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 29.00', 'VISA ****4242 29.00'], ['SERVICE FEE'], false],
    ['the same with a GRAND TOTAL 29 and cash', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 29.00'], ['SERVICE FEE'], false],
    ['the same with nothing to corroborate the tip', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00'], [], true],
    ['tip 3 inside TOTAL 29, card 29', ['SERVICE FEE 4.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 29.00', 'VISA ****4242 29.00'], ['SERVICE FEE'], false],
    ['card 26 and GRAND TOTAL 29 disagree', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 29.00', 'VISA ****4242 26.00'], [], true],
    ['GRAND TOTAL 26 and card 29 disagree', ['SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 26.00', 'VISA ****4242 29.00'], [], true],
    ['a corroborated outside tip excludes the inside reading: fee 1 on a balance of 4', ['SERVICE FEE 1.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'VISA ****4242 29.00'], [], true],
    ['a discount row is not stored and is flagged when the card and GRAND TOTAL disagree, as no balance is settled', ['DISCOUNT ON SERVICE FEE 2.00', 'TAX 2.00', 'TIP 4.00', 'TOTAL 24.00', 'GRAND TOTAL 28.00', 'VISA ****4242 24.00'], [], true],
    ['no inside-tip fee is confirmed when card 26 and GRAND TOTAL 29 disagree: a $1 fee on subtotal 20, tax 2, tip 3', ['SERVICE FEE 1.00', 'TAX 2.00', 'TOTAL 26.00', 'TIP 3.00', 'GRAND TOTAL 29.00', 'VISA ****4242 26.00'], [], true],
  ])('one evidence rule: %s', (_name, rows, stored, flagged) => {
    const r = parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', ...rows));
    expect(r.items.filter((i) => i.afterSubtotal).map((i) => i.description)).toEqual(stored);
    expect(r.feesWithheld).toBe(flagged);
  });

  // The reviewer's P11 bill (tip 4 on top of TOTAL 24, confirmed by GRAND TOTAL 28, balance exactly 2) read with a reduction of a fee and with genuine fees carrying the same words.
  const p11 = (row: string) => parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', row, 'TAX 2.00', 'TIP 4.00', 'TOTAL 24.00', 'GRAND TOTAL 28.00'));
  it.each(['DISCOUNT ON SERVICE FEE 2.00', 'CREDIT ON SERVICE FEE 2.00', 'WAIVER OF SERVICE FEE 2.00', 'REFUND FOR DELIVERY FEE 2.00', 'ADJUSTMENT TO SERVICE FEE 2.00'])('never stores the explicit reduction of a fee %s, and flags the balance it leaves', (row) => {
    const r = p11(row);
    expect(r.items.filter((i) => i.afterSubtotal)).toEqual([]);
    expect(r.feesWithheld).toBe(true);
  });

  it('reads the P11 bill through the reader without storing the discount as a fee, and warns', async () => {
    const r = await readAs(2950, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'DISCOUNT ON SERVICE FEE 2.00', 'TAX 2.00', 'TIP 4.00', 'TOTAL 24.00', 'GRAND TOTAL 28.00', 'CASH 30.00', 'CHANGE 2.00'));
    expect(r.items.map((i) => i.amount)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each(['DAMAGE WAIVER FEE 2.00', 'CREDIT CARD FEE 2.00', 'REVERSAL FEE 2.00', 'ADJUSTMENT FEE 2.00', 'REFUND PROCESSING FEE 2.00', 'DISCOUNT CLUB FEE 2.00'])('keeps the genuine fee %s on the same bill', (row) => {
    const r = p11(row);
    expect(r.items.filter((i) => i.afterSubtotal).map((i) => i.amount)).toEqual([2]);
    expect(r.feesWithheld).toBe(false);
  });

  it('does not flag a named-fee row the printed totals show is no charge', () => {
    expect(parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE WAIVER 2.00', 'TAX 2.00', 'TOTAL 22.00')).feesWithheld).toBe(false);
  });

  it.each([
    ['no tax line', ['MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'DISCOUNT ON SERVICE FEE 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00']],
    ['no total line', ['MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00']],
  ])('warns instead of dropping a withheld fee silently: %s', async (name, rows) => {
    const r = await readAs(2700 + rows.length, lines('FEE MART', ...rows));
    expect(r.items.map((i) => i.amount)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each([
    ['a fee and a discount on it together', ['MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'SERVICE FEE DISCOUNT 2.00', 'TAX 2.00', 'TOTAL 24.00', 'VISA ****4242 24.00']],
    ['a fee label with a trailing name', ['MILK 20.00', 'SUBTOTAL 20.00', 'DELIVERY FEE - DOORDASH 3.00', 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00']],
    ['a fee label with a trailing name and no tax or total line', ['MILK 20.00', 'SUBTOTAL 20.00', 'DELIVERY FEE - DOORDASH 3.00']],
    ['a fee label with a trailing region', ['MILK 20.00', 'SUBTOTAL 20.00', 'ENVIRONMENTAL FEE CA 3.00', 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00']],
  ])('leaves out fees the receipt cannot confirm and flags them for review: %s', async (name, rows) => {
    const r = await readAs(2800 + name.length, lines('FEE MART', ...rows));
    expect(r.items.map((i) => i.amount)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('reads the same bills through the reader without a missing-lines warning', async () => {
    const tax = await readAs(2100, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE TAX 2.00', 'TOTAL 22.00', 'VISA ****4242 22.00'));
    expect(withPosition(tax)).toEqual([[20, false]]);
    expect(tax.readError).toBeNull();
    const card = await readAs(2101, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'CARD PROCESSING FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'));
    expect(withPosition(card)).toEqual([[20, false], [4, true]]);
    expect(card.readError).toBeNull();
    const early = await readAs(2102, lines('FEE MART', 'MILK 20.00', 'TOTAL 26.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'VISA ****4242 26.00'));
    expect(withPosition(early)).toEqual([[20, false], [4, true]]);
    expect(early.readError).toBeNull();
  });
});

describe('a fee is confirmed by the whole receipt, wherever its pictures split it', () => {
  it('does not store a fee on the next picture that the total and card charge there do not support, and says the lines may be missing', async () => {
    const card = await readAs(3100, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'TOTAL 22.00', 'VISA ****4242 22.00')]);
    expect(card.items.map((i) => i.amount)).toEqual([20]);
    expect(card.readError).toMatch(/may be missing/);
    const cash = await readAs(3101, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'TOTAL 30.00', 'CASH 30.00')]);
    expect(cash.items.map((i) => i.amount)).toEqual([20]);
    expect(cash.readError).toMatch(/may be missing/);
  });

  it('does not store a model-recovered fee that the whole receipt does not support', async () => {
    const r = await readAs(3102, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('TOTAL 22.00', 'VISA ****4242 22.00')], [() => items(['SERVICE FEE', 4])]);
    expect(r.items.map((i) => i.amount)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('keeps a fee on the first picture when tax and the total that confirm it are on the next, like the one-picture bill', async () => {
    const split = await readAs(3103, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')]);
    const whole = await readAs(3104, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'));
    expect(withPosition(split)).toEqual([[20, false], [4, true]]);
    expect(withPosition(split)).toEqual(withPosition(whole));
    expect(split.readError).toBeNull();
  });

  it('without a model request, keeps a fee once when the next picture repeats it and the bill already adds up', async () => {
    // OCR-only control: the keyed scenario that forces both model requests is "keeps them when the fee is on the lines the next picture repeats…".
    const r = await readAs(3105, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00'), lines('SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')], [() => items(['SERVICE FEE', 4])]);
    expect(r.asked).toBe(0);
    expect(withPosition(r)).toEqual([[20, false], [4, true]]);
    expect(r.readError).toBeNull();
  });
});

describe('a fee kept from one picture is paired with the model rereading that picture', () => {
  const reread = (...rows: [string, number][]) => [() => items(...rows)];
  // The model reads the rows on the first picture and nothing on the second, whichever it is asked first.
  const secondPictureBlank = (...rows: [string, number][]) => {
    const answer = (body: Ask) => (pictureOf(body) === sentPictures[0] ? items(...rows) : items());
    return [answer, answer];
  };

  it('does not stand a reread fee in for an unread item when the fee and its total are on different pictures, like the one-picture bill', async () => {
    const reply = () => reread(['MILK', 20], ['SERVICE FEE', 4]);
    const splitReply = () => secondPictureBlank(['MILK', 20], ['SERVICE FEE', 4]);
    const split = await readAs(3200, [lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00')], splitReply());
    const whole = await readAs(3201, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'), reply());
    expect(withPosition(whole)).toEqual([[20, false], [4, true]]);
    expect(whole.readError).toMatch(/may be missing/);
    expect(withPosition(split)).toEqual(withPosition(whole));
    expect(split.readError).toMatch(/may be missing/);
  });

  it('keeps the item the model recovers beside a fee on a different picture than its total, like the one-picture bill', async () => {
    const reply = () => reread(['MILK', 20], ['EGGS', 5], ['SERVICE FEE', 4]);
    const splitReply = () => secondPictureBlank(['MILK', 20], ['EGGS', 5], ['SERVICE FEE', 4]);
    const split = await readAs(3202, [lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00')], splitReply());
    const whole = await readAs(3203, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), reply());
    expect(amounts(whole).sort((a, b) => a - b)).toEqual([4, 5, 20]);
    expect(whole.readError).toBeNull();
    expect(amounts(split).sort((a, b) => a - b)).toEqual([4, 5, 20]);
    expect(withPosition(split).filter(([, below]) => below)).toEqual([[4, true]]);
    expect(split.readError).toBeNull();
  });
});

describe('a model reread never erases a fee the receipt text confirmed, and never saves a fee the receipt text rejected', () => {
  /** The model's rows for each picture, by the picture it is sent, whatever order the reader asks in. */
  const byPicture = (...perPicture: [string, number][][]) => {
    const answer = (body: Ask) => items(...(perPicture[sentPictures.indexOf(body.messages[1]?.images?.[0] ?? '')] ?? []));
    return perPicture.map(() => answer);
  };
  const F7B = [lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00')];
  const control = (seed: number) => readAs(seed, lines(...F7B, ''), [() => items(['MILK', 20], ['EGGS', 5], ['SERVICE FEE', 4])]);
  const settled = (r: Read) => [named(r).map(([d, a]) => `${d} ${a}`), r.items.map((i) => i.afterSubtotal), r.readError];

  it('keeps the confirmed fee and the recovered item when the model also lists the fee on the totals picture', async () => {
    const one = await control(3400);
    const split = await readAs(3401, F7B, byPicture([['MILK', 20], ['EGGS', 5], ['SERVICE FEE', 4]], [['SERVICE FEE', 4]]));
    expect(amounts(one).sort((a, b) => a - b)).toEqual([4, 5, 20]);
    expect(one.readError).toBeNull();
    expect(split.asked).toBeGreaterThan(0);
    expect(settled(split)).toEqual(settled(one));
  });

  it('keeps them when the fee is on the lines the next picture repeats and the model reads it on both pictures', async () => {
    const one = await control(3406);
    const rows = [[['MILK', 20], ['EGGS', 5], ['SERVICE FEE', 4]], [['SERVICE FEE', 4]]] as [string, number][][];
    const reached: number[] = [];
    const split = await readAs(3402, [F7B[0], lines('SUBTOTAL 25.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00')],
      rows.map(() => (body: Ask) => { const k = sentPictures.indexOf(body.messages[1]?.images?.[0] ?? ''); reached.push(k); return items(...(rows[k] ?? [])); }));
    expect(reached.sort()).toEqual([0, 1]);
    expect(settled(split)).toEqual(settled(one));
  });

  it('keeps the confirmed fee when the model misreads a totals picture as a fee, like the one-picture bill', { timeout: 30000 }, async () => {
    const whole = await readAs(3403, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'));
    const split = await readAs(3404, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')], byPicture([['MILK', 20], ['SERVICE FEE', 4]], [['SERVICE FEE', 4]]));
    expect(withPosition(whole)).toEqual([[20, false], [4, true]]);
    expect(split.asked).toBeGreaterThan(0);
    expect(settled(split)).toEqual(settled(whole));
  });

  it('places a fee on the picture whose row reads as it, not on an earlier row that only shares its words and digits', async () => {
    const r = await readAs(3405, [lines('FEE MART', 'SERVICE FEE PLATTER 14.00', 'EGGS', 'SUBTOTAL 19.00'), lines('SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 25.00', 'VISA ****4242 25.00')],
      byPicture([['SERVICE FEE PLATTER', 14], ['EGGS', 5]], []));
    expect(named(r)).toEqual([['SERVICE FEE PLATTER', 14], ['EGGS', 5], ['SERVICE FEE', 4]]);
    expect(r.items.map((i) => i.afterSubtotal)).toEqual([false, false, true]);
    expect(r.readError).toBeNull();
  });

  it.each(['DELIVERY FEE - DOORDASH 4.00', 'ENVIRONMENTAL FEE CA 4.00'])('saves no later-picture %s as an item, from the receipt text or from the model, and says lines may be missing', async (row) => {
    const pictures = [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines(row, 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')];
    const text = await readAs(3410 + row.length, pictures);
    expect(amounts(text)).toEqual([20]);
    expect(text.readError).toMatch(/may be missing/);
    const model = await readAs(3430 + row.length, [pictures[0], lines('TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')], byPicture([], [[row.replace(/ 4\.00$/, ''), 4]]));
    expect(model.asked).toBeGreaterThan(0);
    expect(amounts(model)).toEqual([20]);
    expect(model.readError).toMatch(/may be missing/);
  });
});

describe('the four reader repros: a printed fee survives the model, picture order and payment figures', () => {
  const reply = (fields: Record<string, unknown>) => ({ status: 200, content: JSON.stringify(fields) });

  it('keeps a printed fee when the model reads a tip on the totals picture, as the model-off read does', async () => {
    const pictures = [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00'), lines('TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')];
    const off = await readAs(3500, pictures);
    expect(withPosition(off)).toEqual([[20, false], [4, true]]);
    let reached = 0;
    const on = await readAs(3501, pictures, [() => { reached++; return reply({ tip: 4, items: [] }); }, () => { reached++; return reply({ tip: 4, items: [] }); }]);
    expect(reached).toBeGreaterThan(0);
    expect(withPosition(on)).toEqual(withPosition(off));
    expect(on.readError).toBeNull();
  });

  it('puts a fee after an unpriced SUBTOTAL heading on its own picture, in the joined bill\'s order', async () => {
    const joined = await readAs(3502, lines('FEE MART', 'SUBTOTAL', 'SERVICE FEE 4.00', 'MILK 20.00', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'));
    const split = await readAs(3503, [lines('FEE MART', 'SUBTOTAL', 'SERVICE FEE 4.00'), lines('MILK 20.00', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00')]);
    expect(named(joined)).toEqual([['SERVICE FEE', 4], ['MILK', 20], ['SERVICE FEE', 4]]);
    expect(withPosition(joined)).toEqual([[4, false], [20, false], [4, true]]);
    expect(withPosition(split)).toEqual(withPosition(joined));
  });

  it('never saves a fee the receipt prints below its subtotal as the missing purchase when the model rereads the same picture', async () => {
    let reached = 0;
    const r = await readAs(3504, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'DELIVERY FEE - DOORDASH 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'),
      [() => { reached++; return items(['MILK', 20], ['DELIVERY FEE - DOORDASH', 4]); }]);
    expect(reached).toBe(1);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('still saves a fee-named purchase printed above the subtotal', async () => {
    const r = await readAs(3505, lines('FEE MART', 'MILK 20.00', 'DELIVERY FEE - DOORDASH 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'));
    expect(amounts(r)).toEqual([20, 4]);
    expect(r.readError).toBeNull();
  });

  it('confirms no fee when the card charge and GRAND TOTAL disagree with no tip printed, and leaves it out with a warning', async () => {
    expect(feeBalance({ subtotal: 20, tax: 2, total: 26, tip: null, paid: [26, 29] })).toBeNull();
    const r = await readAs(3506, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'GRAND TOTAL 29.00', 'VISA ****4242 26.00'));
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  /** The model's reply for each picture, by the picture it is sent, whatever order the reader asks in. */
  const keyed = (...perPicture: Reply[]) => perPicture.map(() => (body: Ask) => perPicture[sentPictures.indexOf(body.messages[1]?.images?.[0] ?? '')] ?? reply({ items: [] }));

  it('keeps a model-recovered fee-named purchase above the subtotal on one picture when another picture prints a rejected fee of the same price', async () => {
    const r = await readAs(3600, [lines('FEE MART', 'MILK 20.00', 'BAG FEE', 'SUBTOTAL 24.00'), lines('DELIVERY FEE - DOORDASH 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')],
      keyed(reply({ items: [{ description: 'MILK', amount: 20 }, { description: 'BAG FEE', amount: 4 }] }), reply({ items: [] })));
    expect(r.asked).toBeGreaterThan(0);
    expect(amounts(r)).toEqual([20, 4]);
  });

  it('lets a recognised fee on a later picture reach the balance check when the model recovers the total, and keeps it', async () => {
    const r = await readAs(3620, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00')],
      keyed(reply({ items: [] }), reply({ total: 24, items: [{ description: 'SERVICE FEE', amount: 4 }] })));
    expect(r.asked).toBeGreaterThan(0);
    expect(withPosition(r)).toEqual([[20, false], [4, true]]);
  });

  it('keeps a fee when GRAND TOTAL carries a note that names the fee', async () => {
    const r = await readAs(3640, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'GRAND TOTAL 26.00 INCLUDES SERVICE FEE 4.00', 'VISA ****4242 26.00'));
    expect(amounts(r)).toEqual([20, 4]);
    expect(r.readError).toBeNull();
  });

  it('keeps a fee when an unannotated GRAND TOTAL is paid by one card share and cash, in the parser and the reader', async () => {
    const text = lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'GRAND TOTAL 26.00', 'VISA ****4242 16.00', 'CASH 10.00');
    expect(parseReceiptText(text).items.filter((i) => i.afterSubtotal).map((i) => i.amount)).toEqual([4]);
    const r = await readAs(3660, text);
    expect(amounts(r)).toEqual([20, 4]);
    expect(r.readError).toBeNull();
  });

  it('keeps a model-recovered BAG FEE above the subtotal when another row on the same picture prints a rejected fee of the same price', async () => {
    const r = await readAs(3680, lines('FEE MART', 'MILK 20.00', 'BAG FEE', 'SUBTOTAL 24.00', 'DELIVERY FEE - DOORDASH 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['BAG FEE', 4])]);
    expect(r.asked).toBe(1);
    expect(amounts(r)).toEqual([20, 4]);
  });

  it('sends a recognised fee printed on the subtotal picture through the balance check, so it never stands in for an unread purchase', async () => {
    const r = await readAs(3700, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['SERVICE FEE', 4])]);
    expect(r.asked).toBe(1);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each([
    ['lists the fee twice', [['MILK', 20], ['SERVICE FEE', 4], ['SERVICE FEE', 4]]],
    ['spells the fee with a hyphen', [['MILK', 20], ['SERVICE-FEE', 4]]],
  ] as [string, [string, number][]][])('saves no unsupported printed fee as the missing purchase when the model %s', async (label, rows) => {
    const r = await readAs(3740 + label.length * 20, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(...rows)]);
    expect(r.asked).toBe(1);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('keeps both of two identical printed fee rows when the model recovers the total and lists both', async () => {
    const r = await readAs(3800, lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'SERVICE FEE 4.00', 'TAX 2.00'), [() => ({ status: 200, content: JSON.stringify({ total: 30, items: [{ description: 'SERVICE FEE', amount: 4 }, { description: 'SERVICE FEE', amount: 4 }] }) })]);
    expect(r.asked).toBe(1);
    expect(withPosition(r)).toEqual([[20, false], [4, true], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it('keeps a later-picture fee the model labels with other punctuation once its printed row is matched', async () => {
    const r = await readAs(3820, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 26, items: [{ description: 'SERVICE-FEE', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it.each([['SERVICE CHARGE', 0], ['SVC FEE', 1], ['SERVICE FEES', 2], ['SERVICE', 3]] as [string, number][])('never saves a reworded %s as the purchase missing beside a printed fee of the same price, and says lines may be missing', async (label, k) => {
    const text = lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00');
    const same = await readAs(6000 + k * 40, text, [() => items(['MILK', 20], [label, 4])]);
    expect(same.asked).toBe(1);
    expect(amounts(same)).toEqual([20]);
    expect(same.readError).toMatch(/may be missing/);
  });

  it.each([['SERVICE CHARGE', 0], ['SVC FEE', 1], ['SERVICE FEES', 2], ['SERVICE', 3]] as [string, number][])('never saves a reworded %s from the picture that prints the fee as the purchase missing on another, and says lines may be missing', async (label, k) => {
    const pictures = [lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00'), lines('SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00')];
    const rows = [items(['MILK', 20]), items([label, 4])];
    const reached: number[] = [];
    const across = await readAs(6400 + k * 40, pictures, rows.map(() => (body: Ask) => { const at = sentPictures.indexOf(body.messages[1]?.images?.[0] ?? ''); reached.push(at); return rows[at] ?? reply({ items: [] }); }));
    expect(reached).toContain(1);
    expect(amounts(across)).toEqual([20]);
    expect(across.readError).toMatch(/may be missing/);
  });

  it('saves a reread purchase whose name only partly matches a printed item row that has no price, never as the printed fee', async () => {
    const r = await readAs(6800, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['CHOCOLATE EGGS', 4])]);
    expect(withPosition(r)).toEqual([[20, false], [4, false]]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', 'CHOCOLATE EGGS']);
    expect(r.readError).toBeNull();
  });

  it('takes no store heading as purchase evidence', async () => {
    const heading = await readAs(7000, lines('SERVICE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['SERVICE', 4])]);
    expect(amounts(heading)).toEqual([20]);
    expect(heading.readError).toMatch(/may be missing/);
  });

  it('takes no store heading as purchase evidence even when the reread line is exactly the heading', async () => {
    const r = await readAs(7010, lines('SERVICE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['SERVICE MART', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('identifies the store heading by its printed row, so one that carries a store number is still no purchase', async () => {
    const head = await readAs(7012, lines('SERVICE MART #42', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['SERVICE MART #42', 4])]);
    expect(amounts(head)).toEqual([20]);
    expect(head.readError).toMatch(/may be missing/);
  });

  it('takes a street address under the store name as store details, never a purchase', async () => {
    const r = await readAs(7016, lines('SERVICE MART #42', '12 OAK ST', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['12 OAK ST', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('saves a real unpriced PHONE CASE as a purchase, not as store details', async () => {
    const phone = await readAs(7014, lines('FEE MART', 'MILK 20.00', 'PHONE CASE', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['PHONE CASE', 4])]);
    expect(named(phone).map(([d]) => d)).toEqual(['MILK', 'PHONE CASE']);
    expect(phone.readError).toBeNull();
  });

  it('saves a real unpriced RECEIPT BOOK as a purchase, since only what a row prints marks store details', async () => {
    const r = await readAs(7780, lines('FEE MART', 'MILK 20.00', 'RECEIPT BOOK', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['RECEIPT BOOK', 4])]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', 'RECEIPT BOOK']);
    expect(r.readError).toBeNull();
  });

  it('keeps a reread of a priced fee-named line out of fee matching, so a distinct reworded surcharge still takes its own printed row', async () => {
    const r = await readAs(7820, lines('FEE MART', 'MILK 20.00', 'NY FEE 4.00', 'SUBTOTAL 24.00', 'NY SURCHARGE 4.00', 'TAX 2.00'), [() => ({ status: 200, content: JSON.stringify({ total: 30, items: [{ description: 'MILK', amount: 20 }, { description: 'NY FEE', amount: 4 }, { description: 'NY SURCHARGE APPLIED', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, false], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it('takes a numbered invoice row under the store name as store details, not a purchase', async () => {
    const inv = await readAs(7860, lines('SERVICE MART #42', 'INVOICE NO. 4907', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['INVOICE NO. 4907', 4])]);
    expect(amounts(inv)).toEqual([20]);
    expect(inv.readError).toMatch(/may be missing/);
  });

  it('takes a numbered invoice row with a copy suffix as store details, not a purchase', async () => {
    const r = await readAs(7872, lines('SERVICE MART #42', 'INVOICE NO. 4907 (COPY)', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['INVOICE NO. 4907 (COPY)', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('takes an indented numbered invoice row as store details too', async () => {
    const r = await readAs(7876, lines('SERVICE MART #42', '    INVOICE NO. 4907 (COPY)', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['INVOICE NO. 4907 (COPY)', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('gives an exact line one of two identically named printed rows and lets a longer line take the other', async () => {
    const r = await readAs(8100, lines('FEE MART', 'MILK 20.00', 'APPLE', 'APPLE', 'SUBTOTAL 29.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ['APPLE', 4], ['ORGANIC APPLE', 5])]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', 'APPLE', 'ORGANIC APPLE']);
    expect(r.readError).toBeNull();
  });

  it('warns when a fee-named reread line fits an occupied purchase row and no printed fee, even though another fee is confirmed', async () => {
    const r = await readAs(8140, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'DELIVERY FEE 3.00', 'SERVICE FEE WAIVER 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'), [() => items(['MILK', 20], ['EGGS', 5], ['EGGS FEE', 4], ['DELIVERY FEE', 3])]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', 'DELIVERY FEE', 'EGGS']);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each([['PHONE (BLACK)', 7864], ['TICKET 2 ADULTS', 7868]] as [string, number][])('saves a real item named %s, whose name only resembles a store detail, as a purchase', async (name, seed) => {
    const r = await readAs(seed, lines('FEE MART', 'MILK 20.00', name, 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], [name, 4])]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', name]);
    expect(r.readError).toBeNull();
  });

  it('keeps a purchase matched to an unpriced row out of fee matching, so a distinct reworded surcharge still takes its own printed row', async () => {
    const r = await readAs(7900, lines('FEE MART', 'MILK 20.00', 'NY FEE', 'SUBTOTAL 24.00', 'NY SURCHARGE 4.00', 'TAX 2.00'), [() => ({ status: 200, content: JSON.stringify({ total: 30, items: [{ description: 'MILK', amount: 20 }, { description: 'NY FEE', amount: 4 }, { description: 'NY SURCHARGE APPLIED', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, false], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it('keeps a reworded purchase on its own unpriced row out of fee matching, so a distinct surcharge keeps its printed row', async () => {
    const r = await readAs(7940, lines('FEE MART', 'MILK 20.00', 'NY BAG', 'SUBTOTAL 24.00', 'NY SURCHARGE 4.00', 'TAX 2.00'), [() => ({ status: 200, content: JSON.stringify({ total: 30, items: [{ description: 'MILK', amount: 20 }, { description: 'NY BAG FEE', amount: 4 }, { description: 'NY SURCHARGE APPLIED', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, false], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it('recovers a distinct purchase on the printed row an exact line leaves free, on a receipt with no fee', async () => {
    const r = await readAs(7980, lines('FEE MART', 'MILK 20.00', 'APPLE', 'RED APPLE', 'SUBTOTAL 29.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ['APPLE', 4], ['ORGANIC RED APPLE', 5])]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK', 'APPLE', 'ORGANIC RED APPLE']);
    expect(r.readError).toBeNull();
  });

  it('still warns that lines may be missing when a fee is confirmed but a reread purchase could not be tied to one printed row', async () => {
    const r = await readAs(8020, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ['EGGS', 5], ['CHOCOLATE EGGS', 4], ['SERVICE FEE', 4])]);
    expect(withPosition(r)).toEqual([[20, false], [4, true], [5, false]]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('never lets a reread repeat of a confirmed fee stand in for a second purchase on the one unpriced row', async () => {
    const r = await readAs(8060, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 29.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 35.00', 'VISA ****4242 35.00'), [() => items(['MILK', 20], ['EGGS', 5], ['CHOCOLATE EGGS', 4], ['SERVICE FEE', 4])]);
    expect(withPosition(r)).toEqual([[20, false], [4, true]]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('pairs a reread line with the priced row it repeats and still recovers the unpriced row of the same name', async () => {
    const r = await readAs(7700, lines('FEE MART', 'MILK 20.00', 'EGGS 3.00', 'EGGS', 'SUBTOTAL 27.00', 'TAX 2.00', 'TOTAL 29.00', 'VISA ****4242 29.00'), [() => items(['MILK', 20], ['EGGS', 3], ['EGGS', 4])]);
    expect([...amounts(r)].sort((x, y) => x - y)).toEqual([3, 4, 20]);
    expect(r.readError).toBeNull();
  });

  it('never lets a reworded line and an exact line share one printed row when the exact one is not a fee-priced line', async () => {
    const r = await readAs(7740, lines('FEE MART', 'MILK 20.00', 'EGGS', 'APPLES', 'SUBTOTAL 29.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ['EGGS', 5], ['CHOCOLATE EGGS', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each([[[4, 5]], [[5, 4]]] as [number[]][])('compares every reread claim on a printed item row before the fee-price filter, whichever comes first: %j', async (order) => {
    const r = await readAs(order[0] === 4 ? 7500 : 7540, lines('FEE MART', 'MILK 20.00', 'EGGS', 'APPLES', 'SUBTOTAL 29.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ...order.map((a): [string, number] => ['EGGS', a]))]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('leaves two reread copies of one purchase out when their tax marks differ, rather than choosing by reply order', async () => {
    const reply2 = (first: boolean) => ({ status: 200, content: JSON.stringify({ items: [{ description: 'MILK', amount: 20 }, { description: 'EGGS', amount: 4, taxed: first }, { description: 'EGGS', amount: 4, taxed: !first }] }) });
    for (const [seed, first] of [[7580, true], [7620, false]] as [number, boolean][]) {
      const r = await readAs(seed, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => reply2(first)]);
      expect(amounts(r)).toEqual([20]);
      expect(r.readError).toMatch(/may be missing/);
    }
  });

  it.each([[[4, 5]], [[5, 4]]] as [number[]][])('leaves two reread lines of one printed name at different prices out, whichever comes first: %j', async (order) => {
    const r = await readAs(order[0] === 4 ? 7300 : 7340, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'DELIVERY FEE 5.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ...order.map((a): [string, number] => ['EGGS', a]))]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('gives each of two identically named printed item rows its own reread line', async () => {
    const r = await readAs(7380, lines('FEE MART', 'MILK 20.00', 'EGGS', 'EGGS', 'SUBTOTAL 28.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'), [() => items(['MILK', 20], ['EGGS', 4], ['EGGS', 4])]);
    expect(amounts(r)).toEqual([20, 4, 4]);
    expect(r.readError).toBeNull();
  });

  it('saves a reread purchase that extends the first printed row, even when that row has no price and comes before every priced one', async () => {
    const r = await readAs(7020, lines('FEE MART', 'EGGS', 'MILK 20.00', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['CHOCOLATE EGGS', 4])]);
    expect(withPosition(r)).toEqual([[20, false], [4, false]]);
    expect(r.readError).toBeNull();
  });

  it('never lets one printed item row stand for two reread lines', async () => {
    const r = await readAs(7040, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['EGGS', 4], ['CHOCOLATE EGGS', 4])]);
    expect(amounts(r)).toEqual([20, 4]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it.each([[['CHOCOLATE EGGS', 'EGGS']], [['EGGS', 'CHOCOLATE EGGS']]] as [string[]][])('decides two printed purchase rows and two reread lines the same in either order: %j', async (order) => {
    const r = await readAs(order[0] === 'EGGS' ? 7060 : 7070, lines('FEE MART', 'MILK 20.00', 'EGGS', 'CHOCOLATE', 'SUBTOTAL 28.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 30.00', 'VISA ****4242 30.00'), [() => items(['MILK', 20], ...order.map((d): [string, number] => [d, 4]))]);
    expect(named(r).map(([d]) => d).sort()).toEqual(['CHOCOLATE EGGS', 'EGGS', 'MILK']);
    expect(r.readError).toBeNull();
  });

  it('never turns a reread credit into the printed fee of the same price', async () => {
    const r = await readAs(7080, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 26, items: [{ description: 'CREDIT ON SERVICE FEE', amount: 4 }] }) })]);
    expect(named(r).map(([d]) => d)).toEqual(['MILK']);
  });

  it.each([[['SERVICE CHARGE', 'DELIVERY SURCHARGE']], [['DELIVERY SURCHARGE', 'SERVICE CHARGE']]] as [string[]][])('keeps two equally priced printed fees when the model rewords both, in either order: %j', async (order) => {
    const r = await readAs(order[0] === 'SERVICE CHARGE' ? 7200 : 7240, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'DELIVERY FEE 4.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 30, items: order.map((description) => ({ description, amount: 4 })) }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, true], [4, true]]);
    expect(named(r).map(([d]) => d).sort()).toEqual(['DELIVERY FEE', 'MILK', 'SERVICE FEE']);
    expect(r.readError).toBeNull();
  });

  it('keeps two printed surcharges when the model rewords both with the same trailing word', async () => {
    const r = await readAs(7420, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE SURCHARGE 4.00', 'DELIVERY SURCHARGE 4.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 30, items: [{ description: 'SERVICE SURCHARGE APPLIED', amount: 4 }, { description: 'DELIVERY SURCHARGE APPLIED', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, true], [4, true]]);
    expect(named(r).map(([d]) => d).sort()).toEqual(['DELIVERY SURCHARGE', 'MILK', 'SERVICE SURCHARGE']);
    expect(r.readError).toBeNull();
  });

  it.each([[['SERVICE CHARGE', 'DELIVERY FEE']], [['DELIVERY FEE', 'SERVICE CHARGE']]] as [string[]][])('keeps both printed fees whichever order the model lists a relabelled one and an exact one: %j', async (order) => {
    const reply30 = { status: 200, content: JSON.stringify({ total: 30, items: order.map((description) => ({ description, amount: 4 })) }) };
    const r = await readAs(order[0] === 'SERVICE CHARGE' ? 7120 : 7160, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'DELIVERY FEE 4.00', 'TAX 2.00')], [() => items(), () => reply30]);
    expect(withPosition(r)).toEqual([[20, false], [4, true], [4, true]]);
    expect(named(r).map(([d]) => d).sort()).toEqual(['DELIVERY FEE', 'MILK', 'SERVICE FEE']);
    expect(r.readError).toBeNull();
  });

  it('never takes a reread line for a purchase because an unpriced row below the subtotal has its name', async () => {
    const r = await readAs(6840, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 24.00', 'SERVICE', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['SERVICE', 4])]);
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('sends a fee a later picture prints under another label to the balance check as that printed row', async () => {
    const r = await readAs(6880, [lines('FEE MART', 'MILK 20.00', 'SUBTOTAL 20.00'), lines('SERVICE FEE 4.00', 'TAX 2.00')],
      [() => items(), () => ({ status: 200, content: JSON.stringify({ total: 26, items: [{ description: 'SERVICE CHARGE', amount: 4 }] }) })]);
    expect(withPosition(r)).toEqual([[20, false], [4, true]]);
    expect(r.readError).toBeNull();
  });

  it('still saves a distinct recovered purchase priced like a printed fee when a printed row names it, or when no printed fee has that price', async () => {
    const named = await readAs(4700, lines('FEE MART', 'MILK 20.00', 'BAG FEE', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 26.00'), [() => items(['MILK', 20], ['BAG FEE', 4])]);
    expect(amounts(named)).toEqual([20, 4]);
    const other = await readAs(4720, lines('FEE MART', 'MILK 20.00', 'EGGS', 'SUBTOTAL 25.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 31.00', 'VISA ****4242 31.00'), [() => items(['MILK', 20], ['EGGS', 5])]);
    expect([...amounts(other)].sort((a, b) => a - b)).toEqual([4, 5, 20]);
    expect(other.readError).toBeNull();
  });

  it('leaves a fee out and warns when a card payment disagrees with GRAND TOTAL, though an item name contains cash', async () => {
    const r = await readAs(3720, lines('FEE MART', 'PAPER CASH ENVELOPES 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'GRAND TOTAL 29.00', 'VISA ****4242 26.00'));
    expect(amounts(r)).toEqual([20]);
    expect(r.readError).toMatch(/may be missing/);
  });

  it('still confirms a fee on a genuine split tender, where the card takes only part of the whole payment', () => {
    const r = parseReceiptText(lines('MILK 20.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TOTAL 26.00', 'VISA ****4242 16.00', 'CASH 10.00'));
    expect(r.items.filter((i) => i.afterSubtotal).map((i) => i.amount)).toEqual([4]);
  });
});
