/** Seeds a few synthetic receipts (pictures drawn here, never photos of real receipts) in the Receipts inbox. */
import sharp from 'sharp';
import type { Helpers } from './helpers.js';
import type { PeopleAccounts } from './people-accounts.js';
import { prepareFile, writeReceiptFile } from '../../services/receiptFiles.js';

interface SampleItem { description: string; amount: number; taxed: boolean | null; category: [string, string] | null; source?: 'remembered' | 'ai' }
interface SampleReceipt {
  store: string; daysAgo: number; lines: string[];
  fields: { total: number; subtotal?: number; tax?: number; cardCharge?: number; cardLastFour?: string } | null;
  items: SampleItem[]; state?: 'open' | 'aside'; uploader: 'john' | 'jane';
}

const SAMPLES: SampleReceipt[] = [
  {
    store: 'TARGET', daysAgo: 1, uploader: 'john',
    lines: ['TARGET', 'Expect More. Pay Less.', 'SAMPLE TOWN - 555-010-0199', '{date} 05:42 PM', '', 'HEALTH AND BEAUTY', '041554 DOVE DEO STICK T $5.00', 'GROCERY', 'GG SHRD CHEDDAR N $4.00', 'GG 2% MILK GAL N $3.00', 'TOYS', 'BLD BLOCKS SET T $12.00', 'SUBTOTAL $24.00', 'T = TAX 10.000 on $17.00 $1.70', 'TOTAL $25.70', 'VISA CHARGE *7733 $25.70'],
    fields: { total: 25.7, subtotal: 24, tax: 1.7, cardCharge: 25.7, cardLastFour: '7733' },
    items: [
      { description: 'DOVE DEO STICK', amount: 5, taxed: true, category: ['Daily Living', 'Personal Supplies'], source: 'remembered' },
      { description: 'GG SHRD CHEDDAR', amount: 4, taxed: false, category: ['Daily Living', 'Groceries'], source: 'ai' },
      { description: 'GG 2% MILK GAL', amount: 3, taxed: false, category: ['Daily Living', 'Groceries'], source: 'ai' },
      { description: 'BLD BLOCKS SET', amount: 12, taxed: true, category: null },
    ],
  },
  {
    store: 'PUBLIX', daysAgo: 4, uploader: 'jane',
    lines: ['PUBLIX', 'Where Shopping is a Pleasure', '{date} 11:08 AM', 'ORGANIC BANANAS F 2.49', 'SOURDOUGH LOAF F 4.25', 'PAPER TOWELS 8PK T 3.98', 'SUBTOTAL 10.72', 'SALES TAX 6.5% 0.26', 'TOTAL 10.98', 'MASTERCARD ****4412 10.98'],
    fields: { total: 10.98, subtotal: 10.72, tax: 0.26, cardCharge: 10.98, cardLastFour: '4412' },
    items: [
      { description: 'ORGANIC BANANAS', amount: 2.49, taxed: false, category: null },
      { description: 'SOURDOUGH LOAF', amount: 4.25, taxed: false, category: null },
      { description: 'PAPER TOWELS 8PK', amount: 3.98, taxed: true, category: null },
    ],
  },
  { store: 'COSTCO', daysAgo: 6, uploader: 'john', lines: ['(a creased photo the reader could not make out)'], fields: null, items: [] },
  {
    store: 'MAPLE HARDWARE', daysAgo: 9, uploader: 'john', state: 'aside',
    lines: ['MAPLE HARDWARE', '{date}', 'WOOD SCREWS 100CT T 6.49', 'TOTAL 6.94', 'VISA ****7733 6.94'],
    fields: { total: 6.94, cardCharge: 6.94, cardLastFour: '7733' },
    items: [{ description: 'WOOD SCREWS 100CT', amount: 6.49, taxed: true, category: null }],
  },
];

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

async function drawReceipt(lines: string[], blurred: boolean): Promise<Buffer> {
  const text = lines.map((l, i) => `<text x="24" y="${44 + i * 26}" font-family="DejaVu Sans Mono, monospace" font-size="19" fill="#111">${escapeXml(l)}</text>`).join('');
  const height = Math.max(420, 80 + lines.length * 26);
  const svg = `<svg width="520" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#fbfaf6"/>${text}</svg>`;
  const image = sharp(Buffer.from(svg)).png();
  return blurred ? sharp(await image.toBuffer()).blur(2.5).png().toBuffer() : image.toBuffer();
}

export async function seedReceipts(
  { db, today }: Helpers,
  { johnId, janeId, jVisa }: PeopleAccounts,
  receiptsRoot: string,
): Promise<number> {
  console.log('Creating synthetic receipts...');
  const category = (pair: [string, string] | null): number | null => {
    if (!pair) return null;
    const row = db.prepare('SELECT id FROM categories WHERE group_name = ? AND sub_name = ?').get(pair[0], pair[1]) as { id: number } | undefined;
    return row?.id ?? null;
  };
  const addReceipt = db.prepare(`
    INSERT INTO receipts (uploaded_by, state, read_status, reader, store_name, purchase_date, total, subtotal, tax, card_charge, card_last_four, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const addFile = db.prepare('INSERT INTO receipt_files (receipt_id, page, sha256, kind, bytes, width, height, has_preview) VALUES (?, 0, ?, ?, ?, ?, ?, ?)');
  const addField = db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, ?, 'builtin')");
  const addItem = db.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, amount, taxed, category_id, category_source, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin')
  `);

  const [y, m, d] = today.split('-').map(Number);
  for (const [index, sample] of SAMPLES.entries()) {
    const day = new Date(y, m - 1, d - sample.daysAgo);
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const printed = `${String(day.getMonth() + 1).padStart(2, '0')}/${String(day.getDate()).padStart(2, '0')}/${day.getFullYear()}`;
    const picture = await drawReceipt(sample.lines.map((l) => l.replace('{date}', printed)), index % 2 === 1);
    const prepared = await prepareFile(picture);
    writeReceiptFile(receiptsRoot, prepared);

    const f = sample.fields;
    const created = `${date} 18:00:00`;
    const id = Number(addReceipt.run(
      sample.uploader === 'john' ? johnId : janeId, sample.state ?? 'open', f ? 'read' : 'unreadable', f ? 'builtin' : null,
      f ? sample.store : null, f ? date : null, f?.total ?? null, f?.subtotal ?? null, f?.tax ?? null, f?.cardCharge ?? null, f?.cardLastFour ?? null, created,
    ).lastInsertRowid);
    if (!f) db.prepare("UPDATE receipts SET read_error = 'Could not find a total on this receipt.' WHERE id = ?").run(id);
    addFile.run(id, prepared.sha256, prepared.kind, prepared.stored.length, prepared.width, prepared.height, prepared.preview ? 1 : 0);
    if (f) for (const name of ['storeName', 'purchaseDate', 'total', 'subtotal', 'tax', 'cardCharge', 'cardLastFour']) {
      if (name === 'storeName' || name === 'purchaseDate' || f[name as keyof typeof f] !== undefined) addField.run(id, name);
    }
    sample.items.forEach((it, i) => {
      const categoryId = category(it.category);
      addItem.run(id, i, it.description, it.amount, it.taxed === null ? null : it.taxed ? 1 : 0, categoryId, categoryId ? (it.source ?? 'remembered') : null);
    });
  }

  // Apple Pay prints a number that is not the card's own: Ledger learns it once a person confirms a match.
  db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(jVisa, '4410');
  return SAMPLES.length;
}
