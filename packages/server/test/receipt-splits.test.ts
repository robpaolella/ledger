import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';
import { migrateReceiptSplits } from '../src/db/migrate-receipt-splits.js';

// Intent (LEDG-41 receipt-splits, "split a matched charge by its receipt's items"): a matched charge
// is split by the receipt's items; each item's category comes from item memory for that store, then
// the optional local model, else waits for a person's pick; tax is shared over taxed items; parts equal
// the charge; a person's own category or split is never overwritten; Unmatch takes back exactly what the
// receipt made. The worked examples are the plan card's. Stores, items and amounts are made up. The only
// stand-in is the local model: a real HTTP server on this machine answering the same requests Ollama
// does, so the checks that keep a model local and the validation of its answers run for real.

const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', () => ({
  get sqlite() { return handle.current; },
  get db() { return drizzle(handle.current as never); },
}));

const model = {
  on: false,
  /** The prompt of every item-categorizing request, as the household's model would read it. */
  asked: [] as string[],
  /** What the stand-in answers per item description; a description it does not know is left out. */
  answer: new Map<string, number>(),
  /** While set, replies wait for it, so a test can change things while the model is thinking. */
  hold: null as Promise<void> | null,
};
let ollama: Server;

import { attachReceipt, reviewTakenOver, stageOf, unmatchReceipt } from '../src/services/receiptMatch.js';
import {
  SPLIT_AUTO_KEY, TAX_SHARE_KEY, applyReceiptSplit, autoSplitReceipt, computeParts, itemKey, learnFromCorrection, pickItemCategory,
  autoSplitSoon, leavesChargeHeld, receiptEdited, recoverUnmatchedSplits, splitStatus, sweepReceiptSplits, undoReceiptSplit, type SplitItem,
} from '../src/services/receiptSplit.js';
import { parseReceiptText } from '../src/services/receiptParser.js';
import { setConfig } from '../src/services/appConfig.js';
import { saveSplits } from '../src/services/splits.js';

const SUPPLIES = 1;
const GROCERIES = 2;
const KIDS = 3;
let db: Database.Database;

function fixture(): Database.Database {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, last_four TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE account_owners (account_id INTEGER REFERENCES accounts(id), user_id INTEGER REFERENCES users(id));
    CREATE TABLE categories (id INTEGER PRIMARY KEY, type TEXT NOT NULL DEFAULT 'expense', group_name TEXT, sub_name TEXT, display_name TEXT);
    CREATE TABLE merchants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
      date TEXT NOT NULL, description TEXT NOT NULL, bank_description TEXT, note TEXT,
      category_id INTEGER REFERENCES categories(id), merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL, categorize_confidence REAL, needs_review INTEGER DEFAULT 0, categorize_source TEXT
    );
    CREATE TABLE transaction_splits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id), amount REAL NOT NULL,
      merchant_id INTEGER REFERENCES merchants(id), note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE transaction_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'open', reason TEXT NOT NULL, assignee_id INTEGER REFERENCES users(id),
      note TEXT, flagged_by INTEGER, resolved_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP, resolved_at TEXT
    );
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info', title TEXT NOT NULL, body TEXT, action_label TEXT, action_target TEXT,
      dedupe_key TEXT, is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, dedupe_key)
    );
    CREATE TABLE transfer_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, from_transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      to_transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'linked'
    );
    CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE category_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER, description TEXT NOT NULL DEFAULT '', merchant_id INTEGER,
      amount REAL NOT NULL DEFAULT 0, corrected_category_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'correction'
    );
    INSERT INTO users (id, username, role) VALUES (1, 'sample-owner', 'owner');
    INSERT INTO accounts (id, name, last_four) VALUES (1, 'Sample Visa', '4416');
    INSERT INTO account_owners VALUES (1, 1);
    INSERT INTO categories (id, type, group_name, sub_name, display_name) VALUES
      (1, 'expense', 'Daily Living', 'Personal Supplies', 'Personal Supplies'),
      (2, 'expense', 'Food', 'Groceries', 'Groceries'),
      (3, 'expense', 'Children', 'Toys', 'Toys');
  `);
  migrateReceipts(d);
  migrateReceiptMatching(d);
  migrateReceiptSplits(d);
  return d;
}

interface Line { d: string; amount: number; taxed?: boolean | null; category?: number; source?: 'typed' | 'ai'; /** A fee printed below the receipt's subtotal. */ late?: boolean }

function receipt(o: { store?: string; total: number; subtotal?: number | null; tax?: number | null; tip?: number | null; cardCharge?: number | null; lines: Line[] }): number {
  const id = Number(db.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, subtotal, tax, tip, card_charge, card_last_four, tender)
    VALUES ('open', 'read', ?, '2026-12-18', ?, ?, ?, ?, ?, '4416', 'card')
  `).run(o.store ?? 'Target', o.total, o.subtotal ?? null, o.tax ?? null, o.tip ?? null, o.cardCharge ?? null).lastInsertRowid);
  o.lines.forEach((l, i) => db.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, amount, taxed, category_id, category_source, source, after_subtotal) VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin', ?)
  `).run(id, i, l.d, l.amount, l.taxed === undefined || l.taxed === null ? null : l.taxed ? 1 : 0, l.category ?? null, l.category ? (l.source ?? 'typed') : null, l.late ? 1 : 0));
  return id;
}

function charge(amount: number, o: { category?: number; confidence?: number | null; text?: string } = {}): number {
  return Number(db.prepare('INSERT INTO transactions (account_id, date, description, bank_description, amount, category_id, categorize_confidence) VALUES (1, ?, ?, ?, ?, ?, ?)')
    .run('2026-12-19', o.text ?? 'TARGET 00028456', o.text ?? 'TARGET 00028456', amount, o.category ?? null, o.category ? (o.confidence === undefined ? null : o.confidence) : null).lastInsertRowid);
}

const match = (r: number, t: number): void => { expect(attachReceipt(db, r, t, { by: 'manual' })).toMatchObject({ ok: true }); };
const parts = (t: number) => (db.prepare('SELECT category_id AS c, amount AS a, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t) as { c: number; a: number; note: string | null }[]);
const txn = (t: number) => db.prepare('SELECT category_id AS c, categorize_confidence AS conf, categorize_source AS src, needs_review AS nr FROM transactions WHERE id = ?').get(t) as { c: number | null; conf: number | null; src: string | null; nr: number };
const sum = (xs: number[]) => Math.round(xs.reduce((s, x) => s + x, 0) * 100) / 100;

beforeAll(async () => {
  ollama = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/status') { res.end(JSON.stringify({ cloud: { disabled: true } })); return; }
    if (req.method === 'GET' && req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'stand-in', model: 'stand-in' }] })); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const prompt = (JSON.parse(raw) as { messages: { content: string }[] }).messages.slice(-1)[0].content;
      model.asked.push(prompt);
      const answer = new Map(model.answer);
      if (model.hold) await model.hold;
      const results = [...prompt.matchAll(/^(\d+): (.+) \(\d+\.\d\d\)$/gm)]
        .flatMap(([, key, description]) => (answer.has(description) ? [{ key: Number(key), categoryId: answer.get(description) }] : []));
      res.end(JSON.stringify({ message: { content: JSON.stringify({ results }) } }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => ollama.once('listening', r));
});
afterAll(() => { ollama.close(); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
  db = fixture();
  handle.current = db;
  model.on = false;
  model.asked = [];
  model.answer = new Map();
  model.hold = null;
});
afterEach(() => { vi.useRealTimers(); });

/** Set up the household's local model, answering with a category for the items it knows. */
function useModel(answers: [string, number][] = []): void {
  model.on = true;
  model.answer = new Map(answers);
  setConfig(db, 'llm.base_url', `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
  setConfig(db, 'receipts.vision_model', 'stand-in');
}

// The three receipts of the plan card: deodorant (supplies), milk and cheese (groceries), a toy.
const targetLines = (taxed: boolean): Line[] => [
  { d: 'DOVE DEO STICK', amount: 5.0, taxed: taxed ? true : null, category: SUPPLIES },
  { d: 'MILK CHEESE', amount: 7.0, taxed: taxed ? false : null, category: GROCERIES },
  { d: 'LEGO SET', amount: 12.0, taxed: taxed ? true : null, category: KIDS },
];

describe('how the charge is shared (the plan card\'s worked examples)', () => {
  it('shares $2.00 tax over $5.00 and $15.00 as 5.50 and 16.50 of 22.00', () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    expect(applyReceiptSplit(db, r)).toEqual({ ok: true, kind: 'split' });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
  });

  it('shares tax only over the lines marked taxed: 5.50, 7.00 and 13.20 of 25.70', () => {
    const r = receipt({ total: 25.7, tax: 1.7, lines: targetLines(true) });
    const t = charge(25.7);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 7], [KIDS, 13.2]]);
  });

  it('shares tax over every item when the receipt marks none, or when asked to always: 5.35, 7.50 and 12.85', () => {
    const r = receipt({ total: 25.7, tax: 1.7, lines: targetLines(false) });
    const t = charge(25.7);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.35], [GROCERIES, 7.5], [KIDS, 12.85]]);

    const marked = receipt({ total: 25.7, tax: 1.7, lines: targetLines(true) });
    const t2 = charge(25.7);
    match(marked, t2);
    setConfig(db, TAX_SHARE_KEY, 'all');
    applyReceiptSplit(db, marked);
    expect(parts(t2).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.35], [GROCERIES, 7.5], [KIDS, 12.85]]);
  });

  it('keeps an item\'s own discount with that item and shares a whole-receipt coupon and a fee like tax', () => {
    // Lines: 10.00 supplies with its 2.00 discount; 10.00 groceries; a 3.00 whole-receipt coupon; tax 1.60; a 1.00 bag fee.
    // Items net 18.00; shared pool = 1.60 + 1.00 - 3.00 = -0.40 over the two items by their net (8 and 10).
    const r = receipt({
      total: 17.6, subtotal: 16, tax: 1.6,
      lines: [
        { d: 'SHAMPOO', amount: 10, category: SUPPLIES }, { d: 'SHAMPOO COUPON', amount: -2 },
        { d: 'CEREAL', amount: 10, category: GROCERIES }, { d: 'BAG FEE', amount: 1 }, { d: 'ORDER COUPON', amount: -3 },
      ],
    });
    const t = charge(17.6);
    match(r, t);
    applyReceiptSplit(db, r);
    // The pool of -0.40 is shared 8:10, so -0.18 and -0.22.
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7.82], [GROCERIES, 9.78]]);
    expect(sum(parts(t).map((p) => p.a))).toBe(17.6);
  });

  it('gives leftover cents to the largest part (the first of equals) so the parts always equal the charge', () => {
    const items = [1, 2, 3].map((n): SplitItem & { categoryId: number } => ({ rowId: n, description: `ITEM ${n}`, quantity: 1, net: 3.33, taxed: null, categoryId: n, categorySource: 'typed' }));
    const out = computeParts(10, { items, couponsC: 0 }, { total: 10, subtotal: null, tax: 0.01, tip: null }, 'taxed')!;
    expect(out.map((p) => p.amount)).toEqual([3.34, 3.33, 3.33]);
    expect(sum(out.map((p) => p.amount))).toBe(10);
  });

  it('shares a tip line over all items, taxed or not', () => {
    const r = receipt({ store: 'Sample Cafe', total: 20, tax: 0, tip: 4, lines: [{ d: 'COFFEE', amount: 5, category: GROCERIES, taxed: false }, { d: 'PASTRIES', amount: 15, category: KIDS, taxed: true }] });
    const t = charge(24);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[GROCERIES, 6], [KIDS, 18]]);
  });

  it('infers a tip from a charge above the total when the receipt has a blank tip line, over all items and not only the taxed ones', () => {
    // Coffee 5.00 untaxed, pastries 15.00 taxed with 1.00 tax; the tip line reads 0 and the card paid 25.00 of 21.00.
    const r = receipt({ store: 'Sample Cafe', total: 21, subtotal: 20, tax: 1, tip: 0, lines: [{ d: 'COFFEE', amount: 5, category: GROCERIES, taxed: false }, { d: 'PASTRIES', amount: 15, category: KIDS, taxed: true }] });
    const t = charge(25);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[GROCERIES, 6], [KIDS, 19]]);
  });

  it('gives the leftover cent to the largest category part, not to the largest single item', () => {
    // Groceries holds two 2.00 items (4.00); kids one 3.00 item. The 0.01 tax goes to groceries.
    const r = receipt({ total: 7.01, tax: 0.01, lines: [{ d: 'APPLES', amount: 2, category: GROCERIES }, { d: 'BREAD', amount: 2, category: GROCERIES }, { d: 'PUZZLE', amount: 3, category: KIDS }] });
    const t = charge(7.01);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[GROCERIES, 4.01], [KIDS, 3]]);
  });

  it('does not split when the items read cannot explain the charge: $17 of items under a $24 printed subtotal is no fee', () => {
    const r = receipt({ total: 25.7, subtotal: 24, tax: 1.7, lines: [{ d: 'DOVE DEO STICK', amount: 5, category: SUPPLIES }, { d: 'MILK CHEESE', amount: 7, category: GROCERIES }, { d: 'LEGO SET', amount: 5, category: KIDS }] });
    const t = charge(25.7);
    match(r, t);
    expect(splitStatus(db, r)).toMatchObject({ state: 'unreconciled', preview: null });
    expect(applyReceiptSplit(db, r)).toEqual({ ok: false, reason: 'not_ready' });
    expect(parts(t)).toEqual([]);
  });

  it('does not split a $22 charge against a receipt whose card payment was $12, or a charge $1 above its total plus the printed tip', () => {
    const lines: Line[] = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];
    const paidPart = receipt({ total: 22, subtotal: 20, tax: 2, cardCharge: 12, lines });
    const t1 = charge(22);
    match(paidPart, t1);
    expect(splitStatus(db, paidPart).state).toBe('differs');
    expect(applyReceiptSplit(db, paidPart)).toEqual({ ok: false, reason: 'not_ready' });
    expect(parts(t1)).toEqual([]);

    const tipped = receipt({ total: 22, subtotal: 20, tax: 2, tip: 3, lines });
    const t2 = charge(26);
    match(tipped, t2);
    expect(splitStatus(db, tipped).state).toBe('differs');
    expect(applyReceiptSplit(db, tipped)).toEqual({ ok: false, reason: 'not_ready' });
  });

  it('splits a credit by a refund receipt that prints its lines with negative prices, categorizing them through the model like any receipt', async () => {
    useModel([['GROCERIES BAG', GROCERIES]]);
    const r = receipt({ total: -22, tax: -2, lines: [{ d: 'DEODORANT', amount: -5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: -15 }] });
    const t = charge(-22);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]).toContain('GROCERIES BAG (15.00)');
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, -5.5], [GROCERIES, -16.5]]);
  });

  it('splits a credit by a refund receipt with negative parts that lower the same categories', () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    db.prepare('UPDATE receipts SET is_refund = 1 WHERE id = ?').run(r);
    const t = charge(-22);
    match(r, t);
    expect(applyReceiptSplit(db, r)).toEqual({ ok: true, kind: 'split' });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, -5.5], [GROCERIES, -16.5]]);
    unmatchReceipt(db, r);
    expect(parts(t)).toEqual([]);
  });

  it('writes each part\'s item names as its note', () => {
    const r = receipt({ total: 26.7, tax: 1.7, lines: [...targetLines(true), { d: 'LEGO BOOK', amount: 1, taxed: true, category: KIDS }] });
    const t = charge(26.7);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => p.note)).toEqual(['DOVE DEO STICK', 'MILK CHEESE', 'LEGO SET; LEGO BOOK']);
  });
});

describe('where each item\'s category comes from', () => {
  it('uses item memory for that store first, asks the model only about the rest with past corrections, and lands the split in Review', async () => {
    useModel([['LEGO SET', KIDS], ['DOVE DEO STICK', GROCERIES]]);
    db.prepare('INSERT INTO category_feedback (transaction_id, description, amount, corrected_category_id, kind) VALUES (NULL, ?, 9.99, ?, ?)').run('PAST BOARD GAME', KIDS, 'correction');
    // Remembered at Target; the model would have said otherwise.
    db.prepare('INSERT INTO receipt_item_memory (store_key, item_key, category_id) VALUES (?, ?, ?)').run('target', itemKey('DOVE DEO STICK'), SUPPLIES);
    const r = receipt({ total: 25.7, tax: 1.7, lines: [{ d: 'DOVE DEO STICK 00123456', amount: 5, taxed: true }, { d: 'MILK CHEESE', amount: 7, taxed: false, category: GROCERIES, source: 'typed' }, { d: 'LEGO SET', amount: 12, taxed: true }] });
    const t = charge(25.7);
    match(r, t);
    await autoSplitReceipt(db, r);

    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]).toContain('LEGO SET');
    expect(model.asked[0]).not.toContain('DOVE DEO STICK 00123456');
    expect(model.asked[0]).toContain('PAST BOARD GAME');
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 7], [KIDS, 13.2]]);
    expect(txn(t)).toMatchObject({ c: null, src: 'receipt', nr: 1 });
    expect(db.prepare("SELECT status, reason FROM transaction_reviews WHERE transaction_id = ?").get(t)).toEqual({ status: 'open', reason: 'auto_low_confidence' });
  });

  it('with no model, leaves an item with no memory waiting under Needs you, and splits once a person has picked it', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15 }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);

    expect(parts(t)).toEqual([]);
    expect(splitStatus(db, r)).toMatchObject({ state: 'needs_pick', pickItems: [{ description: 'GROCERIES BAG', amount: 15 }] });
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'needs', reason: 'split_pick' });

    const row = (db.prepare("SELECT id FROM receipt_items WHERE description = 'GROCERIES BAG'").get() as { id: number }).id;
    expect(pickItemCategory(db, r, row, GROCERIES)).toBe(true);
    await autoSplitReceipt(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'matched', reason: null });
  });

  it('remembers a pick for that store only, so the same item at another store still waits', async () => {
    const first = receipt({ total: 10, lines: [{ d: 'MILK', amount: 4 }, { d: 'SOAP', amount: 6, category: SUPPLIES }] });
    match(first, charge(10));
    const milk = (db.prepare("SELECT id FROM receipt_items WHERE description = 'MILK'").get() as { id: number }).id;
    pickItemCategory(db, first, milk, GROCERIES);

    const same = receipt({ total: 8, lines: [{ d: 'Milk', amount: 8 }] });
    const other = receipt({ store: 'Hardware Hut', total: 8, lines: [{ d: 'Milk', amount: 8 }] });
    match(same, charge(8));
    match(other, charge(8, { text: 'HARDWARE HUT' }));
    expect(splitStatus(db, same).state).toBe('ready');
    expect(splitStatus(db, other).state).toBe('needs_pick');
  });

  it('keeps an item that has no category waiting when the model answers a category that does not exist, or nothing', async () => {
    useModel([['MYSTERY ITEM', 999]]);
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'MYSTERY ITEM', amount: 15 }, { d: 'UNKNOWN GADGET', amount: 0.5 }] });
    const t = charge(22.5);
    db.prepare('UPDATE receipts SET total = 22.5 WHERE id = ?').run(r);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(model.asked).toHaveLength(1);
    expect(parts(t)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_items WHERE receipt_id = ? AND category_id IS NOT NULL').get(r)).toEqual({ n: 1 });
    expect(splitStatus(db, r).state).toBe('needs_pick');
  });
});

describe('one category, charges that differ, and a person\'s own work', () => {
  it('sets the category with no split when every item has the same one, and lists it in Review', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'APPLES', amount: 8, category: GROCERIES }, { d: 'BREAD', amount: 12, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toMatchObject({ c: GROCERIES, src: 'receipt', nr: 1 });
    expect(splitStatus(db, r).state).toBe('categorized');
  });

  it('does not split a charge that differs from the receipt total with no tip or tender line, and puts it under Needs you', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(24.5);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toMatchObject({ c: null, src: null });
    expect(splitStatus(db, r).state).toBe('differs');
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'needs', reason: 'split_differs' });
  });

  it('splits a charge the receipt\'s card line accounts for, sharing what other payments covered like a discount', () => {
    // Total 22.00 with a 10.00 gift card: the bank charge is the 12.00 the card paid, not the total.
    const lines: Line[] = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];
    const noCardLine = receipt({ total: 22, subtotal: 20, tax: 2, lines });
    const t1 = charge(12);
    match(noCardLine, t1);
    expect(splitStatus(db, noCardLine).state).toBe('differs');

    const withCardLine = receipt({ total: 22, subtotal: 20, tax: 2, cardCharge: 12, lines });
    const t2 = charge(12);
    match(withCardLine, t2);
    expect(applyReceiptSplit(db, withCardLine)).toEqual({ ok: true, kind: 'split' });
    expect(parts(t2).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 3], [GROCERIES, 9]]);
  });

  it('refuses lines that cannot add up to the charge', () => {
    const wrong = receipt({ total: 22, tax: 2, lines: [{ d: 'SOMETHING', amount: 4, category: SUPPLIES }, { d: 'ANOTHER', amount: 3, category: GROCERIES }] });
    const t = charge(22);
    match(wrong, t);
    expect(splitStatus(db, wrong).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, wrong)).toEqual({ ok: false, reason: 'not_ready' });
    expect(parts(t)).toEqual([]);
  });

  it('never overwrites a category a person set, offers the receipt\'s split, and Unmatch puts the person\'s category back', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22, { category: KIDS, confidence: null });
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(txn(t)).toMatchObject({ c: KIDS, src: null });
    expect(parts(t)).toEqual([]);
    expect(splitStatus(db, r)).toMatchObject({ state: 'handled', replaces: true, preview: [{ categoryId: SUPPLIES, amount: 5.5 }, { categoryId: GROCERIES, amount: 16.5 }] });
    expect(applyReceiptSplit(db, r)).toEqual({ ok: false, reason: 'person_set' });

    expect(applyReceiptSplit(db, r, { replace: true })).toEqual({ ok: true, kind: 'split' });
    expect(parts(t)).toHaveLength(2);
    unmatchReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toMatchObject({ c: KIDS, conf: null, src: null });
  });

  it('never overwrites a split a person made, and a charge Ledger categorized itself may be replaced', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    saveSplits(t, [{ categoryId: KIDS, amount: 10 }, { categoryId: GROCERIES, amount: 12 }], null);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[KIDS, 10], [GROCERIES, 12]]);

    const auto = charge(22, { category: KIDS, confidence: 0.9 });
    const r2 = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    match(r2, auto);
    await autoSplitReceipt(db, r2);
    expect(parts(auto)).toHaveLength(2);
  });

  it('treats a recorded correction as the person\'s decision', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22, { category: KIDS, confidence: 0.8 });
    db.prepare("INSERT INTO category_feedback (transaction_id, corrected_category_id, kind) VALUES (?, ?, 'correction')").run(t, KIDS);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(splitStatus(db, r).state).toBe('handled');
  });
});

describe('Unmatch, Undo split and the Settings switch', () => {
  it('removes a receipt-made split on Unmatch, restores the earlier category and closes the Review item it opened', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toHaveLength(2);

    expect(unmatchReceipt(db, r)).toBe(true);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toEqual({ c: KIDS, conf: 0.6, src: null, nr: 0 });
    expect(db.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'resolved' });
  });

  it('leaves a split a person edited after the receipt made it exactly as they left it', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    saveSplits(t, [{ categoryId: KIDS, amount: 11 }, { categoryId: GROCERIES, amount: 11 }], null);
    unmatchReceipt(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[KIDS, 11], [GROCERIES, 11]]);
  });

  it('Undo split puts the charge back, keeps the match and does not split again by itself, until asked', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(undoReceiptSplit(db, r, { decline: true })).toBe(true);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toMatchObject({ c: null, src: null });
    await autoSplitReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(splitStatus(db, r).state).toBe('declined');
    expect(applyReceiptSplit(db, r)).toEqual({ ok: true, kind: 'split' });
  });

  it('with Split by item automatically off, splits nothing by itself, still splits when a person asks, and catches up when switched back on', async () => {
    setConfig(db, SPLIT_AUTO_KEY, '0');
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'matched', reason: null });

    const held = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t2 = charge(22);
    match(held, t2);
    expect(applyReceiptSplit(db, held)).toEqual({ ok: true, kind: 'split' });

    setConfig(db, SPLIT_AUTO_KEY, '1');
    sweepReceiptSplits(db);
    await vi.waitFor(() => expect(parts(t)).toHaveLength(2));
  });

  it('follows a corrected item: the untouched split is remade from the new category', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    const bag = (db.prepare("SELECT id FROM receipt_items WHERE description = 'GROCERIES BAG'").get() as { id: number }).id;
    pickItemCategory(db, r, bag, SUPPLIES);
    autoSplitSoon(db, r);
    await vi.waitFor(() => expect(txn(t)).toMatchObject({ c: SUPPLIES, src: 'receipt' }));
    expect(parts(t)).toEqual([]);
    unmatchReceipt(db, r);
    expect(txn(t)).toMatchObject({ c: null, src: null });
  });
});

const legId = (t: number, category: number): number => (db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ? AND category_id = ?').get(t, category) as { id: number }).id;
const reviewRow = (t: number) => db.prepare('SELECT status, reason, note, flagged_by AS by FROM transaction_reviews WHERE transaction_id = ?').get(t);

describe('corrections teach the next receipt', () => {
  it('remembers every item written into a re-categorized part, by identity, even when the part\'s note was edited', async () => {
    const r = receipt({ total: 26.7, tax: 1.7, lines: [...targetLines(true), { d: 'LEGO BOOK', amount: 1, taxed: true, category: KIDS }] });
    const t = charge(26.7);
    match(r, t);
    await autoSplitReceipt(db, r);
    const lego = legId(t, KIDS);
    db.prepare("UPDATE transaction_splits SET note = 'birthday presents' WHERE id = ?").run(lego);

    learnFromCorrection(db, t, [{ splitId: lego, categoryId: GROCERIES, was: KIDS }]);
    for (const [name, total] of [['LEGO SET', 12], ['LEGO BOOK', 1]] as const) {
      const next = receipt({ total, lines: [{ d: name, amount: total }] });
      match(next, charge(total));
      expect(splitStatus(db, next).items).toMatchObject([{ description: name, categoryId: GROCERIES, source: 'remembered' }]);
    }
    // The other parts' items keep what they had.
    const other = receipt({ total: 5, lines: [{ d: 'DOVE DEO STICK', amount: 5 }] });
    match(other, charge(5));
    expect(splitStatus(db, other).state).toBe('needs_pick');
  });

  it('lets a part with no note speak only for its own items, and a whole-charge category speak for all of them', async () => {
    const r = receipt({ total: 25.7, tax: 1.7, lines: targetLines(true) });
    const t = charge(25.7);
    match(r, t);
    await autoSplitReceipt(db, r);
    db.prepare('UPDATE transaction_splits SET note = NULL WHERE transaction_id = ?').run(t);
    learnFromCorrection(db, t, [{ splitId: legId(t, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
    expect(db.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory').all()).toEqual([{ k: itemKey('DOVE DEO STICK'), c: KIDS }]);

    learnFromCorrection(db, t, [{ splitId: null, categoryId: GROCERIES, was: null }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory WHERE category_id = ?').get(GROCERIES)).toEqual({ n: 2 });
  });

  it('learns nothing from a charge no receipt split, or from a part given the category it already had', async () => {
    const t = charge(10, { category: KIDS, confidence: null });
    learnFromCorrection(db, t, [{ splitId: null, categoryId: GROCERIES, was: KIDS }]);
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    const t2 = charge(22);
    match(r, t2);
    await autoSplitReceipt(db, r);
    learnFromCorrection(db, t2, [{ splitId: legId(t2, SUPPLIES), categoryId: SUPPLIES, was: SUPPLIES }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory').get()).toEqual({ n: 0 });
  });
});

describe('keeping a split current', () => {
  const twoParts = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];

  it('teaches a change back too: moving deodorant to groceries and back leaves supplies in memory', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    const leg = legId(t, SUPPLIES);
    learnFromCorrection(db, t, [{ splitId: leg, categoryId: GROCERIES, was: SUPPLIES }]);
    learnFromCorrection(db, t, [{ splitId: leg, categoryId: SUPPLIES, was: GROCERIES }]);
    expect(db.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory').all()).toEqual([{ k: 'deodorant', c: SUPPLIES }]);
  });

  it('reopens the split\'s own Review item when a corrected item remakes the split, instead of leaving it closed', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    const bag = (db.prepare("SELECT id FROM receipt_items WHERE description = 'GROCERIES BAG'").get() as { id: number }).id;
    pickItemCategory(db, r, bag, KIDS);
    autoSplitSoon(db, r);
    await vi.waitFor(() => expect(parts(t).map((p) => p.c)).toEqual([SUPPLIES, KIDS]));
    expect(reviewRow(t)).toMatchObject({ status: 'open', reason: 'auto_low_confidence', note: 'Split by receipt items' });
    unmatchReceipt(db, r);
    expect(txn(t)).toMatchObject({ c: KIDS, conf: 0.6 });
    expect(reviewRow(t)).toMatchObject({ status: 'resolved' });
  });

  it('does not take a tip the receipt total already includes a second time', () => {
    const r = receipt({ total: 25, subtotal: 20, tax: 2, tip: 3, cardCharge: 25, lines: twoParts });
    const t = charge(28);
    match(r, t);
    expect(splitStatus(db, r).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, r)).toEqual({ ok: false, reason: 'not_ready' });
    expect(parts(t)).toEqual([]);
    const paid = charge(25);
    unmatchReceipt(db, r);
    match(r, paid);
    expect(splitStatus(db, r).state).toBe('ready');
  });

  it('leaves the split\'s Review item with the household member who took it over, even when a corrected item remakes the split', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    reviewTakenOver(db, t);
    db.prepare('UPDATE transaction_reviews SET assignee_id = 1 WHERE transaction_id = ?').run(t);
    const bag = (db.prepare("SELECT id FROM receipt_items WHERE description = 'GROCERIES BAG'").get() as { id: number }).id;
    pickItemCategory(db, r, bag, KIDS);
    autoSplitSoon(db, r);
    await vi.waitFor(() => expect(parts(t).map((p) => p.c)).toEqual([SUPPLIES, KIDS]));
    unmatchReceipt(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open' });
  });

  it('does not take a tip the total already holds when a fee sits beside it, and takes back a split once its tender is corrected', async () => {
    const r = receipt({ total: 26, subtotal: 20, tax: 2, tip: 3, cardCharge: 26, lines: twoParts });
    const over = charge(29);
    match(r, over);
    expect(splitStatus(db, r).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, r)).toEqual({ ok: false, reason: 'not_ready' });
    unmatchReceipt(db, r);

    for (const auto of ['1', '0']) {
      setConfig(db, SPLIT_AUTO_KEY, auto);
      const r2 = receipt({ total: 22, tax: 2, lines: twoParts });
      const t2 = charge(22);
      match(r2, t2);
      expect(applyReceiptSplit(db, r2)).toMatchObject({ ok: true });
      db.prepare('UPDATE receipts SET card_charge = 12 WHERE id = ?').run(r2);
      autoSplitSoon(db, r2);
      expect(parts(t2)).toEqual([]);
      expect(splitStatus(db, r2).state).toBe('differs');
    }
  });

  it('tells a fee in the subtotal from a tip the total already holds, shares the fee like tax, and leaves an unwritten remainder to a person', () => {
    // Fee 4 sits in the subtotal (24), so the total 26 holds no tip and $29 is the bill plus a second tip.
    const extra = receipt({ total: 26, subtotal: 24, tax: 2, tip: 3, cardCharge: 26, lines: [...twoParts, { d: 'SERVICE FEE', amount: 4 }] });
    const t1 = charge(29);
    match(extra, t1);
    expect(splitStatus(db, extra).state).toBe('ready');
    expect(applyReceiptSplit(db, extra)).toMatchObject({ ok: true });
    // Tax, fee and tip go out by category over 5 and 15: the fee is not an item and has no category of its own.
    expect(parts(t1).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7.25], [GROCERIES, 21.75]]);
    unmatchReceipt(db, extra);

    // Fee 1 in the subtotal (21): the 26 total already holds the 3 tip, so $29 counts it twice.
    const included = receipt({ total: 26, subtotal: 21, tax: 2, tip: 3, cardCharge: 26, lines: [...twoParts, { d: 'SERVICE FEE', amount: 1 }] });
    const t2 = charge(29);
    match(included, t2);
    expect(splitStatus(db, included).state).toBe('unreconciled');
    unmatchReceipt(db, included);
    const t3 = charge(26);
    match(included, t3);
    expect(splitStatus(db, included).state).toBe('ready');

    // A remainder the subtotal and tax leave unexplained cannot be told from a tip already paid, so a person decides.
    const unwritten = receipt({ total: 26, subtotal: 20, tax: 2, tip: 3, cardCharge: 26, lines: twoParts });
    const t4 = charge(29);
    match(unwritten, t4);
    expect(splitStatus(db, unwritten).state).toBe('unreconciled');
    unmatchReceipt(db, unwritten);

    // The same receipt posted at its own total: the $1 beyond subtotal, tax and tip is no fee line, so it is not split either.
    const t5 = charge(26);
    match(unwritten, t5);
    expect(splitStatus(db, unwritten).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, unwritten)).toMatchObject({ ok: false });
    expect(parts(t5)).toEqual([]);
    unmatchReceipt(db, unwritten);

    // A printed tip the card never paid: the 26 pre-tip charge shares the 2 tax and 4 fee over the taxed item only, and no tip.
    const unpaid = receipt({ total: 26, subtotal: 24, tax: 2, tip: 3, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES, taxed: true }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES, taxed: false }, { d: 'SERVICE FEE', amount: 4 }] });
    const t6 = charge(26);
    match(unpaid, t6);
    expect(applyReceiptSplit(db, unpaid)).toMatchObject({ ok: true });
    expect(parts(t6).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 11], [GROCERIES, 15]]);
  });

  it('reads a missing tax line as tax only when the merchandise subtotal agrees with the lines, never as missing items', () => {
    // $5 and $15 read, but the receipt prints a $27 subtotal and total: $7 of merchandise is missing, not tax.
    const missing = receipt({ total: 27, subtotal: 27, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES, taxed: true }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES, taxed: false }] });
    match(missing, charge(27));
    expect(splitStatus(db, missing).state).toBe('unreconciled');
    // A $20 subtotal with a $27 total and no tax line: the $7 is the tax, shared over the one taxed item.
    const unprinted = receipt({ total: 27, subtotal: 20, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES, taxed: true }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES, taxed: false }] });
    const t = charge(27);
    match(unprinted, t);
    expect(applyReceiptSplit(db, unprinted)).toMatchObject({ ok: true });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 12], [GROCERIES, 15]]);
  });

  it('leaves a bill with no printed tax to a person unless the merchandise subtotal is there and no printed tip hides in the gap', async () => {
    const two = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES, taxed: true }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES, taxed: false }];
    // A $4 item the reader missed, then a printed $24 subtotal and a $4 fee below it: the fee cannot stand in for the item.
    const masked = receipt({ total: 30, subtotal: 24, lines: [...two, { d: 'SERVICE FEE', amount: 4, late: true }] });
    const t1 = charge(30);
    match(masked, t1);
    expect(splitStatus(db, masked).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, masked)).toMatchObject({ ok: false });
    await autoSplitReceipt(db, masked);
    expect(parts(t1)).toEqual([]);
    // No subtotal at all: nothing shows the lines are complete.
    const bare = receipt({ total: 27, lines: two });
    const t2 = charge(27);
    match(bare, t2);
    expect(splitStatus(db, bare).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, bare)).toMatchObject({ ok: false });
    await autoSplitReceipt(db, bare);
    expect(parts(t2)).toEqual([]);
    // A printed tip and no tax line: the $6 beyond the subtotal may or may not hold the tip.
    const tipped = receipt({ total: 26, subtotal: 20, tip: 3, lines: two });
    const t3 = charge(26);
    match(tipped, t3);
    expect(splitStatus(db, tipped).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, tipped)).toMatchObject({ ok: false });
    await autoSplitReceipt(db, tipped);
    expect(parts(t3)).toEqual([]);
    // Controls: the subtotal agrees (a fee outside it is left out of the sum), so the whole gap is tax.
    const fee = receipt({ total: 31, subtotal: 20, lines: [...two, { d: 'SERVICE FEE', amount: 4, late: true }] });
    const t4 = charge(31);
    match(fee, t4);
    expect(splitStatus(db, fee).state).toBe('ready');
  });

  it('infers the unprinted tax of a bill whose fee sits inside the subtotal, and refuses the same lines when the fee is below it', async () => {
    // $5 and $15 with a $4 fee above a $24 subtotal: the gap to the $26 total is tax, shared with the fee over 5:15.
    const inside = parseReceiptText(['SAMPLE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TOTAL 26.00'].join('\n'));
    const cats = [SUPPLIES, GROCERIES, null];
    const fromRead = (read: ReturnType<typeof parseReceiptText>) => receipt({ total: read.total!, subtotal: read.subtotal, lines: read.items.map((i, k) => ({ d: i.description, amount: i.amount, category: cats[k] ?? undefined, late: i.afterSubtotal })) });
    const r = fromRead(inside);
    const t = charge(26);
    match(r, t);
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 6.5], [GROCERIES, 19.5]]);
    // The same lines with the fee printed below a $20 subtotal and a $30 total leave $6 of tax; with a $24 subtotal they lack an item.
    const below = parseReceiptText(['SAMPLE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TOTAL 30.00'].join('\n'));
    const ok = fromRead(below);
    const t2 = charge(30);
    match(ok, t2);
    expect(splitStatus(db, ok).state).toBe('ready');
    const short = parseReceiptText(['SAMPLE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 24.00', 'SERVICE FEE 4.00', 'TOTAL 30.00'].join('\n'));
    const missing = fromRead(short);
    const t3 = charge(30);
    match(missing, t3);
    expect(splitStatus(db, missing).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, missing)).toMatchObject({ ok: false });
  });

  it('leaves a card payment above what the lines explain to a person when the receipt has no grand total', async () => {
    const lines = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES, taxed: true }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES, taxed: false }];
    // $20 of items with $2 tax is $22: the other $3 of a $25 card payment has no line.
    const over = receipt({ total: null as unknown as number, subtotal: 20, tax: 2, cardCharge: 25, lines });
    const t = charge(25);
    match(over, t);
    expect(splitStatus(db, over).state).toBe('unreconciled');
    expect(applyReceiptSplit(db, over)).toMatchObject({ ok: false });
    await autoSplitReceipt(db, over);
    expect(parts(t)).toEqual([]);
    // Control: a card payment of exactly what the lines explain splits.
    const exact = receipt({ total: null as unknown as number, subtotal: 20, tax: 2, cardCharge: 22, lines });
    const t2 = charge(22);
    match(exact, t2);
    expect(applyReceiptSplit(db, exact)).toMatchObject({ ok: true });
    expect(parts(t2).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7], [GROCERIES, 15]]);
  });

  it('splits a receipt the built-in reader read with its fee above the subtotal, sharing the fee like tax', () => {
    const read = parseReceiptText(['SAMPLE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SERVICE FEE 4.00', 'SUBTOTAL 24.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 26.00', 'VISA ****4416 26.00'].join('\n'));
    const cats = [SUPPLIES, GROCERIES, GROCERIES];
    const r = receipt({ total: read.total!, subtotal: read.subtotal, tax: read.tax, tip: read.tip, cardCharge: read.cardCharge, lines: read.items.map((i, k) => ({ d: i.description, amount: i.amount, category: cats[k] })) });
    const t = charge(29);
    match(r, t);
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7.25], [GROCERIES, 21.75]]);
  });

  it('splits a receipt the built-in reader read with its fee below the subtotal, sharing the fee like tax and not asking the model about it', async () => {
    const text = ['SAMPLE MART', 'DEODORANT 5.00', 'GROCERIES BAG 15.00', 'SUBTOTAL 20.00', 'SERVICE FEE 4.00', 'TAX 2.00', 'TIP 3.00', 'TOTAL 26.00', 'VISA ****4416 26.00'].join('\n');
    const read = parseReceiptText(text);
    expect(read.items.map((i) => [i.description, i.amount])).toEqual([['DEODORANT', 5], ['GROCERIES BAG', 15], ['SERVICE FEE', 4]]);
    const cats = [SUPPLIES, GROCERIES, null];
    const r = receipt({ total: read.total!, subtotal: read.subtotal, tax: read.tax, tip: read.tip, cardCharge: read.cardCharge, lines: read.items.map((i, k) => ({ d: i.description, amount: i.amount, category: cats[k] ?? undefined, late: i.afterSubtotal })) });
    const t = charge(29);
    match(r, t);
    expect(splitStatus(db, r).state).toBe('ready');
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7.25], [GROCERIES, 21.75]]);
    // The same bill posted at its pre-tip total keeps the fee and tax but no tip.
    unmatchReceipt(db, r);
    const t2 = charge(26);
    match(r, t2);
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    expect(parts(t2).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 6.5], [GROCERIES, 19.5]]);
  });

  it('keeps a receipt whose split was taken back for its tender under Needs you even with Split by item automatically off', async () => {
    setConfig(db, SPLIT_AUTO_KEY, '0');
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'matched', reason: null });
    db.prepare('UPDATE receipts SET card_charge = 12 WHERE id = ?').run(r);
    autoSplitSoon(db, r);
    expect(parts(t)).toEqual([]);
    expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'needs', reason: 'split_differs' });
    // The same unexplained amount is reported with the switch off too: the switch decides whether Ledger writes, not whether a discrepancy shows.
    const plain = receipt({ total: 30, lines: twoParts });
    match(plain, charge(31));
    expect(stageOf(db, plain, { today: '2026-12-20' })).toEqual({ stage: 'needs', reason: 'split_differs' });
  });

  it('keeps a receipt under Needs you when taking back an unsupported split puts a person\'s own category back', async () => {
    for (const auto of ['1', '0']) {
      setConfig(db, SPLIT_AUTO_KEY, auto);
      const r = receipt({ total: 22, tax: 2, lines: twoParts });
      const t = charge(22, { category: KIDS });
      match(r, t);
      expect(applyReceiptSplit(db, r, { replace: true })).toMatchObject({ ok: true });
      db.prepare('UPDATE receipts SET card_charge = 12 WHERE id = ?').run(r);
      autoSplitSoon(db, r);
      expect(txn(t).c).toBe(KIDS);
      expect(stageOf(db, r, { today: '2026-12-20' })).toEqual({ stage: 'needs', reason: 'split_differs' });
      unmatchReceipt(db, r);
    }
  });

  it('keeps the split\'s own Review item through an Undo that resolves it for a user, an explicit reapply and a second Undo', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    undoReceiptSplit(db, r, { userId: 1 });
    expect(applyReceiptSplit(db, r, { replace: true })).toMatchObject({ ok: true });
    expect(reviewRow(t)).toMatchObject({ status: 'open' });
    undoReceiptSplit(db, r, { userId: 1 });
    expect(reviewRow(t)).toMatchObject({ status: 'resolved' });
  });

  it('reconnects two reversed lines of one category, and leaves legs alone when equally long names swap categories', async () => {
    const reread = (r: number, lines: { d: string; c: number }[]): void => {
      db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r);
      lines.forEach((l, i) => db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id, category_source, source) VALUES (?, ?, ?, 5, ?, 'typed', 'builtin')").run(r, i, l.d, l.c));
    };
    setConfig(db, SPLIT_AUTO_KEY, '0');
    const one = receipt({ total: 22, tax: 2, lines: [{ d: 'APPLES', amount: 5, category: GROCERIES }, { d: 'PEARS', amount: 5, category: GROCERIES }, { d: 'DEODORANT', amount: 10, category: SUPPLIES }] });
    const t1 = charge(22);
    match(one, t1);
    expect(applyReceiptSplit(db, one)).toMatchObject({ ok: true });
    const legIds = db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t1);
    db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(one);
    [['DEODORANT', 10, SUPPLIES], ['PEARS', 5, GROCERIES], ['APPLES', 5, GROCERIES]].forEach(([d, a, c], i) => db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, 'typed', 'builtin')").run(one, i, d, a, c));
    autoSplitSoon(db, one);
    expect(db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t1)).toEqual(legIds);
    learnFromCorrection(db, t1, [{ splitId: legId(t1, GROCERIES), categoryId: KIDS, was: GROCERIES }]);
    expect(db.prepare('SELECT item_key AS k FROM receipt_item_memory ORDER BY k').all()).toEqual([{ k: 'apples' }, { k: 'pears' }]);
    db.prepare('DELETE FROM receipt_item_memory').run();

    // Both names agree for far longer than a leg note keeps, so the note cannot tell the two items apart.
    const long = 'LONG NAME '.repeat(40);
    const two = receipt({ total: 11, tax: 1, lines: [{ d: `${long}ONE`, amount: 5, category: SUPPLIES }, { d: `${long}TWO`, amount: 5, category: GROCERIES }] });
    const t2 = charge(11);
    match(two, t2);
    expect(applyReceiptSplit(db, two)).toMatchObject({ ok: true });
    reread(two, [{ d: `${long}ONE`, c: GROCERIES }, { d: `${long}TWO`, c: SUPPLIES }]);
    autoSplitSoon(db, two);
    learnFromCorrection(db, t2, [{ splitId: legId(t2, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory').get()).toEqual({ n: 0 });
  });

  it('tells two items apart that differ only in a SKU, and keeps a stable cent through a reread in the other order, with the switch On and Off', async () => {
    const reread = (r: number, lines: [string, number][]): void => {
      db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r);
      lines.forEach(([d, c], i) => db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id, category_source, source) VALUES (?, ?, ?, 5, ?, 'typed', 'builtin')").run(r, i, d, c));
    };
    const category = (r: number, d: string) => (db.prepare('SELECT category_id AS c FROM receipt_items WHERE receipt_id = ? AND description = ?').get(r, d) as { c: number }).c;
    for (const auto of ['0', '1']) {
      setConfig(db, SPLIT_AUTO_KEY, auto);
      db.prepare('DELETE FROM receipt_item_memory').run();
      // Two $5 lines that differ only by SKU digits swap categories: the legs may not relink to the other item.
      const sku = receipt({ total: 11, tax: 1, lines: [{ d: 'DOG TREATS 100001', amount: 5, category: SUPPLIES }, { d: 'DOG TREATS 200002', amount: 5, category: GROCERIES }] });
      const t1 = charge(11);
      match(sku, t1);
      expect(applyReceiptSplit(db, sku)).toMatchObject({ ok: true });
      reread(sku, [['DOG TREATS 100001', GROCERIES], ['DOG TREATS 200002', SUPPLIES]]);
      autoSplitSoon(db, sku);
      if (auto === '1') await vi.waitFor(() => expect(parts(t1).length).toBe(2));
      learnFromCorrection(db, t1, [{ splitId: legId(t1, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
      // Off: the old legs keep dead links and teach nothing. On: the remade split's SUPPLIES leg holds the 200002 line only.
      if (auto === '0') {
        expect([category(sku, 'DOG TREATS 100001'), category(sku, 'DOG TREATS 200002')]).toEqual([GROCERIES, SUPPLIES]);
        expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory').get()).toEqual({ n: 0 });
      } else {
        expect([category(sku, 'DOG TREATS 100001'), category(sku, 'DOG TREATS 200002')]).toEqual([GROCERIES, KIDS]);
      }
      unmatchReceipt(db, sku);

      // Two $5 lines of different categories share one cent of tax: listing them the other way round leaves the same legs and cents.
      const cent = receipt({ total: 10.01, tax: 0.01, lines: [{ d: 'APPLES', amount: 5, category: SUPPLIES }, { d: 'PEARS', amount: 5, category: GROCERIES }] });
      const t2 = charge(10.01);
      match(cent, t2);
      expect(applyReceiptSplit(db, cent)).toMatchObject({ ok: true });
      const was = db.prepare('SELECT id, category_id AS c, amount AS a FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t2);
      reread(cent, [['PEARS', GROCERIES], ['APPLES', SUPPLIES]]);
      autoSplitSoon(db, cent);
      expect(db.prepare('SELECT id, category_id AS c, amount AS a FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t2)).toEqual(was);
      learnFromCorrection(db, t2, [{ splitId: legId(t2, GROCERIES), categoryId: KIDS, was: GROCERIES }]);
      expect([category(cent, 'APPLES'), category(cent, 'PEARS')]).toEqual([SUPPLIES, KIDS]);
      unmatchReceipt(db, cent);
    }
  });

  it('keeps a reassigned Review item the household\'s through Unmatch and picking the same charge again', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    reviewTakenOver(db, t);
    db.prepare('UPDATE transaction_reviews SET assignee_id = 1 WHERE transaction_id = ?').run(t);
    unmatchReceipt(db, r);
    db.prepare('DELETE FROM receipt_match_rejections').run();
    match(r, t);
    expect(applyReceiptSplit(db, r, { replace: true })).toMatchObject({ ok: true });
    undoReceiptSplit(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open' });
  });

  it('does not reconnect a leg to another item when two same-priced lines swap categories with automatic splitting off', async () => {
    const lines: Line[] = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 5, category: GROCERIES }];
    const r = receipt({ total: 11, tax: 1, lines });
    const t = charge(11);
    match(r, t);
    setConfig(db, SPLIT_AUTO_KEY, '0');
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    const before = (db.prepare('SELECT id, category_id AS c FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t));
    // A reread: the same lines come back with new ids, their categories swapped.
    db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r);
    [['DEODORANT', GROCERIES], ['GROCERIES BAG', SUPPLIES]].forEach(([d, c], i) => db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id, category_source, source) VALUES (?, ?, ?, 5, ?, 'typed', 'builtin')").run(r, i, d, c));
    autoSplitSoon(db, r);
    expect(db.prepare('SELECT id, category_id AS c FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t)).toEqual(before);
    // The leg still noted Deodorant must not teach the bag.
    learnFromCorrection(db, t, [{ splitId: legId(t, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory').get()).toEqual({ n: 0 });
  });

  it('does not close a Review item a household member took over, through Undo, an explicit reapply and a second Undo', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    undoReceiptSplit(db, r);
    reviewTakenOver(db, t);
    db.prepare('UPDATE transaction_reviews SET assignee_id = 1 WHERE transaction_id = ?').run(t);
    expect(applyReceiptSplit(db, r, { replace: true })).toMatchObject({ ok: true });
    undoReceiptSplit(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open' });
  });

  it('keeps teaching after the same lines come back in another order with automatic splitting off', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    setConfig(db, SPLIT_AUTO_KEY, '0');
    expect(applyReceiptSplit(db, r)).toMatchObject({ ok: true });
    const lines = db.prepare('SELECT description, quantity, amount, taxed, category_id, category_source, source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(r) as Record<string, unknown>[];
    db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r);
    lines.reverse().forEach((l, i) => db.prepare('INSERT INTO receipt_items (receipt_id, position, description, quantity, amount, taxed, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r, i, l.description, l.quantity, l.amount, l.taxed, l.category_id, l.category_source, l.source));
    const legIds = db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t);
    autoSplitSoon(db, r);
    expect(db.prepare('SELECT id FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t)).toEqual(legIds);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
    learnFromCorrection(db, t, [{ splitId: legId(t, GROCERIES), categoryId: KIDS, was: GROCERIES }]);
    expect(db.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory').all()).toEqual([{ k: 'groceries bag', c: KIDS }]);
  });

  it('keeps teaching after a reread gives the same lines new ids, even with Split by item automatically off', async () => {
    const r0 = receipt({ total: 22, tax: 2, lines: twoParts });
    const t0 = charge(22);
    match(r0, t0);
    setConfig(db, SPLIT_AUTO_KEY, '0');
    expect(applyReceiptSplit(db, r0)).toMatchObject({ ok: true });
    const lines0 = db.prepare('SELECT position, description, quantity, amount, taxed, category_id, category_source, source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(r0) as Record<string, unknown>[];
    db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r0);
    for (const l of lines0) db.prepare('INSERT INTO receipt_items (receipt_id, position, description, quantity, amount, taxed, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r0, l.position, l.description, l.quantity, l.amount, l.taxed, l.category_id, l.category_source, l.source);
    autoSplitSoon(db, r0);
    expect(parts(t0)).toHaveLength(2);
    learnFromCorrection(db, t0, [{ splitId: legId(t0, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
    expect(db.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory').all()).toEqual([{ k: 'deodorant', c: KIDS }]);
  });

  it('keeps teaching after a reread gives the same lines new ids', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    const lines = db.prepare('SELECT position, description, quantity, amount, taxed, category_id, category_source, source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(r) as Record<string, unknown>[];
    db.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(r);
    for (const l of lines) db.prepare('INSERT INTO receipt_items (receipt_id, position, description, quantity, amount, taxed, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(r, l.position, l.description, l.quantity, l.amount, l.taxed, l.category_id, l.category_source, l.source);
    autoSplitSoon(db, r);
    expect(splitStatus(db, r).state).toBe('applied');
    learnFromCorrection(db, t, [{ splitId: legId(t, SUPPLIES), categoryId: KIDS, was: SUPPLIES }]);
    expect(db.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory').all()).toEqual([{ k: 'deodorant', c: KIDS }]);
  });
});

describe('a person\'s edits end the receipt\'s ownership of what it wrote', () => {
  const twoParts = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];

  it('keeps a split whose leg a person gave another merchant, and says it is edited', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    const merchant = Number(db.prepare("INSERT INTO merchants (name) VALUES ('Corner Shop')").run().lastInsertRowid);
    db.prepare('UPDATE transaction_splits SET merchant_id = ? WHERE id = ?').run(merchant, legId(t, SUPPLIES));
    expect(splitStatus(db, r).state).toBe('handled');
    unmatchReceipt(db, r);
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
  });

  it('keeps a person\'s own wording of a leg note', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    db.prepare("UPDATE transaction_splits SET note = 'for the party' WHERE id = ?").run(legId(t, SUPPLIES));
    unmatchReceipt(db, r);
    expect(parts(t).map((p) => p.note)).toEqual(['for the party', 'GROCERIES BAG']);
  });

  it('never puts back an earlier split after the person changed the amount of the one-category charge that replaced it', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'APPLES', amount: 8, category: GROCERIES }, { d: 'BREAD', amount: 12, category: GROCERIES }] });
    const t = charge(22);
    saveSplits(t, [{ categoryId: KIDS, amount: 10 }, { categoryId: SUPPLIES, amount: 12 }], null);
    match(r, t);
    expect(applyReceiptSplit(db, r, { replace: true })).toEqual({ ok: true, kind: 'category' });
    expect(parts(t)).toEqual([]);
    db.prepare('UPDATE transactions SET amount = 25 WHERE id = ?').run(t);
    unmatchReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(txn(t)).toMatchObject({ c: GROCERIES });
  });

  it('marks a charge edited when a route writes to it after the receipt did, even if the values are put back', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    db.prepare("UPDATE transaction_splits SET note = 'x' WHERE id = ?").run(legId(t, SUPPLIES));
    receiptEdited(db, t);
    db.prepare("UPDATE transaction_splits SET note = 'DEODORANT' WHERE id = ?").run(legId(t, SUPPLIES));
    expect(splitStatus(db, r).state).toBe('handled');
  });

  it('lets go of the categories an earlier split would have restored once a hand edit means Undo never will', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'APPLES', amount: 8, category: GROCERIES }, { d: 'BREAD', amount: 12, category: GROCERIES }] });
    const t = charge(22);
    saveSplits(t, [{ categoryId: KIDS, amount: 10 }, { categoryId: SUPPLIES, amount: 12 }], null);
    match(r, t);
    applyReceiptSplit(db, r, { replace: true });
    expect(() => db.prepare('DELETE FROM categories WHERE id = ?').run(KIDS)).toThrow(/FOREIGN KEY/);
    db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(SUPPLIES, t);
    receiptEdited(db, t);
    db.prepare('DELETE FROM categories WHERE id = ?').run(KIDS);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before').get()).toEqual({ n: 0 });
  });

  it('refuses to delete a category or merchant that Undo would put back, by foreign key, and a merged merchant follows', async () => {
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'APPLES', amount: 8, category: GROCERIES }, { d: 'BREAD', amount: 12, category: GROCERIES }] });
    const t = charge(22);
    const merchant = Number(db.prepare("INSERT INTO merchants (name) VALUES ('Corner Shop')").run().lastInsertRowid);
    saveSplits(t, [{ categoryId: KIDS, amount: 10, merchant: 'Corner Shop' }, { categoryId: SUPPLIES, amount: 12 }], null);
    match(r, t);
    applyReceiptSplit(db, r, { replace: true });
    expect(() => db.prepare('DELETE FROM categories WHERE id = ?').run(KIDS)).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare('DELETE FROM merchants WHERE id = ?').run(merchant)).toThrow(/FOREIGN KEY/);
    unmatchReceipt(db, r);
    expect(db.prepare('SELECT category_id AS c, amount AS a, merchant_id AS m FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t)).toEqual([{ c: KIDS, a: 10, m: merchant }, { c: SUPPLIES, a: 12, m: null }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before').get()).toEqual({ n: 0 });
  });

  describe('after older code unmatched without restoring', () => {
    const lines = [{ d: 'APPLES', amount: 8, category: GROCERIES }, { d: 'BREAD', amount: 12, category: GROCERIES }];
    // The household's own two-leg split, with a merchant and a note on each leg.
    const earlier = () => {
      db.prepare("INSERT OR IGNORE INTO merchants (name) VALUES ('Sam Club')").run();
      const m = (db.prepare("SELECT id FROM merchants WHERE name = 'Sam Club'").get() as { id: number }).id;
      return [{ c: KIDS, a: 10, m, n: 'school shoes' }, { c: SUPPLIES, a: 12, m: null, n: 'paper' }];
    };
    const legsOf = (t: number) => db.prepare('SELECT category_id AS c, amount AS a, merchant_id AS m, note AS n FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t);
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    // A person's own two-leg split, replaced by the receipt's, then what Unmatch did before splits existed: the link goes and the charge is left as it is.
    const rolledBack = (keepMatch = false): { r: number; t: number } => {
      const r = receipt({ total: 22, tax: 2, lines });
      const t = charge(22);
      saveSplits(t, [{ categoryId: KIDS, amount: 10, note: 'school shoes' }, { categoryId: SUPPLIES, amount: 12, note: 'paper' }], null);
      earlier();
      db.prepare("UPDATE transaction_splits SET merchant_id = (SELECT id FROM merchants WHERE name = 'Sam Club') WHERE transaction_id = ? AND category_id = ?").run(t, KIDS);
      match(r, t);
      applyReceiptSplit(db, r, { replace: true });
      expect(legsOf(t)).not.toEqual(earlier());
      if (!keepMatch) db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r);
      return { r, t };
    };

    // The receipt wrote a two-part split (so legs carry its notes), then older code unmatched it.
    const rolledBackSplit = (): { r: number; t: number } => {
      const r = receipt({ total: 22, tax: 2, lines: [{ d: 'SHOES', amount: 8, category: KIDS }, { d: 'PAPER', amount: 12, category: SUPPLIES }] });
      const t = charge(22);
      match(r, t);
      expect(applyReceiptSplit(db, r)).toEqual({ ok: true, kind: 'split' });
      db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r);
      return { r, t };
    };

    it('keeps the earlier split and the charge it belongs to, and fails a category delete closed, until the upgrade gives the charge back', () => {
      const { r, t } = rolledBack();
      expect(count('receipt_split_before')).toBe(2);
      expect(db.prepare('SELECT receipt_id AS r, transaction_id AS t FROM receipt_split_unmatched').all()).toEqual([{ r, t }]);
      expect(() => db.prepare('DELETE FROM categories WHERE id = ?').run(KIDS)).toThrow(/FOREIGN KEY/);
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
      expect(count('receipt_split_before')).toBe(0);
      expect(count('receipt_split_unmatched')).toBe(0);
      expect(recoverUnmatchedSplits(db)).toBe(0);
    });

    it('gives the charge back even when the receipt was matched again to another charge meanwhile, and leaves that charge alone', () => {
      const { r, t } = rolledBack();
      const other = charge(22);
      match(r, other);
      recoverUnmatchedSplits(db);
      expect(legsOf(t)).toEqual(earlier());
      expect(legsOf(other)).toEqual([]);
    });

    it('leaves a charge a person edited after the receipt wrote it as they left it, and still frees the saved rows', () => {
      const { t } = rolledBack();
      db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(SUPPLIES, t);
      recoverUnmatchedSplits(db);
      expect(legsOf(t)).toEqual([]);
      expect(db.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: SUPPLIES });
      expect(count('receipt_split_before')).toBe(0);
      expect(count('receipt_split_unmatched')).toBe(0);
    });

    it('frees the saved rows only when the original charge is deleted', () => {
      const a = rolledBack();
      db.prepare('DELETE FROM transactions WHERE id = ?').run(a.t);
      expect(count('receipt_split_before')).toBe(0);
      expect(count('receipt_split_unmatched')).toBe(0);
      db.prepare('DELETE FROM categories WHERE id = ?').run(KIDS);
    });

    it('keeps the earlier split of the first charge when the receipt is matched to another charge there and that charge is deleted, leaving the first charge rows', () => {
      const { r, t } = rolledBack();
      const other = charge(22, { category: GROCERIES });
      match(r, other);
      applyReceiptSplit(db, r, { replace: true });
      expect(count('receipt_split_before')).toBe(3);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(other);
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before WHERE transaction_id = ?').get(t)).toEqual({ n: 2 });
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
      const again = rolledBack();
      const second = charge(22, { category: GROCERIES });
      match(again.r, second);
      applyReceiptSplit(db, again.r, { replace: true });
      db.prepare('DELETE FROM transactions WHERE id IN (SELECT ?)').run(second);
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before WHERE transaction_id = ?').get(again.t)).toEqual({ n: 2 });
    });

    it('does not apply the receipt to the original charge before the upgrade has given its earlier split back', () => {
      const { r, t } = rolledBack();
      match(r, t);
      expect(applyReceiptSplit(db, r, { replace: true })).toEqual({ ok: false, reason: 'recovery_pending' });
      expect(count('receipt_split_before')).toBe(2);
    });

    it('leaves the Review item as it is, since an assignment made by older code is not recorded anywhere', async () => {
      const r = receipt({ total: 22, tax: 2, lines });
      const t = charge(22, { category: KIDS, confidence: 0.95 });
      match(r, t);
      await autoSplitReceipt(db, r);
      expect(reviewRow(t)).toMatchObject({ status: 'open', note: 'Split by receipt items' });
      db.exec("INSERT INTO users (id, username, role) VALUES (2, 'sample-member', 'member')");
      db.prepare('UPDATE transaction_reviews SET assignee_id = 2 WHERE transaction_id = ?').run(t);
      db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r);
      recoverUnmatchedSplits(db);
      expect(txn(t).c).toBe(KIDS);
      expect(reviewRow(t)).toMatchObject({ status: 'open', note: 'Split by receipt items' });
      expect(db.prepare('SELECT assignee_id AS a FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ a: 2 });
    });

    it('keeps the saved earlier split through the same receipt matched again, its Undo split and Unmatch, and any other receipt, until the upgrade gives it back', () => {
      const { r, t } = rolledBack();
      const other = receipt({ total: 22, tax: 2, lines });
      match(r, t);
      undoReceiptSplit(db, r, { decline: true });
      unmatchReceipt(db, r);
      match(other, t);
      expect(applyReceiptSplit(db, other, { replace: true })).toEqual({ ok: false, reason: 'recovery_pending' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before WHERE transaction_id = ?').get(t)).toEqual({ n: 2 });
      expect(count('receipt_split_unmatched')).toBe(1);
      unmatchReceipt(db, other);
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
    });

    it('gives the charge its earlier split back after the receipt itself was deleted, and drops the rows of a receipt deleted in the ordinary way', () => {
      const { r, t } = rolledBack();
      db.prepare('DELETE FROM receipts WHERE id = ?').run(r);
      expect(count('receipt_split_before')).toBe(2);
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
      expect(count('receipt_split_before')).toBe(0);
      const r2 = receipt({ total: 22, tax: 2, lines });
      const t2 = charge(22, { category: KIDS });
      match(r2, t2);
      applyReceiptSplit(db, r2, { replace: true });
      expect(count('receipt_split_before')).toBe(1);
      db.prepare('DELETE FROM receipts WHERE id = ?').run(r2);
      expect(count('receipt_split_before')).toBe(0);
      expect(count('receipt_split_unmatched')).toBe(0);
    });

    // The layout a development build left: rows tied to the receipt only, the receipt cascading, one pending row per receipt and charge.
    const legacyShape = (): void => {
      db.exec(`
        DROP TRIGGER receipt_split_unmatched_keep; DROP TRIGGER receipt_split_before_receipt_deleted; DROP TRIGGER receipt_split_pending_edit_legs_u; DROP TRIGGER receipt_split_pending_edit_legs_d; DROP TRIGGER receipt_split_pending_edit_legs_i; DROP TRIGGER receipt_split_pending_edit_txn;
        ALTER TABLE receipt_split_unmatched RENAME TO unmatched_now; ALTER TABLE receipt_split_before RENAME TO before_now;
        CREATE TABLE receipt_split_before (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, category_id INTEGER NOT NULL REFERENCES categories(id), merchant_id INTEGER REFERENCES merchants(id), amount REAL NOT NULL DEFAULT 0, note TEXT);
        INSERT INTO receipt_split_before (id, receipt_id, kind, category_id, merchant_id, amount, note) SELECT id, receipt_id, kind, category_id, merchant_id, amount, note FROM before_now;
        CREATE TABLE receipt_split_unmatched (receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
          transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE, split_json TEXT NOT NULL, PRIMARY KEY (receipt_id, transaction_id));
        INSERT INTO receipt_split_unmatched SELECT receipt_id, transaction_id, split_json FROM unmatched_now;
        DROP TABLE before_now; DROP TABLE unmatched_now;
      `);
    };
    const unowned = () => count('receipt_split_before WHERE transaction_id IS NULL');

    it('ties legacy rows, once, to the charge an older Unmatch left rather than the one matched since, and keeps them across the upgrade and a second boot', () => {
      const { r, t } = rolledBack();
      match(r, charge(22));
      legacyShape();
      migrateReceiptSplits(db);
      migrateReceiptSplits(db);
      expect(db.prepare('SELECT receipt_id AS r, transaction_id AS t FROM receipt_split_unmatched').all()).toEqual([{ r, t }]);
      expect(db.prepare('SELECT DISTINCT transaction_id AS t FROM receipt_split_before').all()).toEqual([{ t }]);
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
    });

    it('keeps legacy rows nothing identifies through recovery, a later match and split on another charge, a second boot, and deleting the receipt', async () => {
      const { r, t } = rolledBack();
      const second = charge(22);
      db.prepare("INSERT INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (?, ?, '{}')").run(r, second);
      legacyShape();
      migrateReceiptSplits(db);
      expect(unowned()).toBe(2);
      expect(recoverUnmatchedSplits(db)).toBe(0);
      const later = charge(22, { category: GROCERIES });
      match(r, later);
      applyReceiptSplit(db, r, { replace: true });
      migrateReceiptSplits(db);
      expect(unowned()).toBe(2);
      unmatchReceipt(db, r);
      expect(unowned()).toBe(2);
      db.prepare('DELETE FROM receipts WHERE id = ?').run(r);
      expect(unowned()).toBe(2);
      expect(recoverUnmatchedSplits(db)).toBe(0);
      expect(legsOf(t)).not.toEqual(earlier());
      expect(count('receipt_split_unmatched')).toBe(2);
    });

    // What ddf56ea allowed after a failed backup: A is pending from an older Unmatch, B writes over the charge for real (its own snapshot is A's allocation).
    const replaced = () => {
      const { r, t } = rolledBack();
      const r2 = receipt({ total: 22, tax: 2, lines });
      const pendingA = db.prepare('SELECT * FROM receipt_split_unmatched WHERE receipt_id = ?').get(r) as { receipt_id: number; transaction_id: number; split_json: string };
      db.prepare('DELETE FROM receipt_split_unmatched').run();
      match(r2, t);
      expect(applyReceiptSplit(db, r2, { replace: true })).toEqual({ ok: true, kind: 'category' });
      db.prepare('INSERT INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (?, ?, ?)').run(pendingA.receipt_id, pendingA.transaction_id, pendingA.split_json);
      return { r, r2, t };
    };
    const savedRows = (t: number) => db.prepare('SELECT receipt_id AS r, kind AS k, category_id AS c, merchant_id AS m, amount AS a, note AS n FROM receipt_split_before WHERE transaction_id = ? ORDER BY id').all(t);
    const holds = (t: number, wrote: number | null) => {
      expect(recoverUnmatchedSplits(db)).toBe(0);
      expect(txn(t).c).toBe(wrote);
      expect(count('receipt_split_unmatched')).toBe(2);
      const rows = savedRows(t) as { k: string; c: number; a: number; m: number | null; n: string | null }[];
      expect(rows.filter((x) => x.k === 'leg').map((x) => ({ c: x.c, a: x.a, m: x.m, n: x.n }))).toEqual(earlier());
      expect(rows.filter((x) => x.k === 'category')).toMatchObject([{ c: GROCERIES }]);
    };
    const collided = () => {
      const x = replaced();
      db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(x.r2);
      return x;
    };

    it('keeps both pending records, their saved rows and the charge exactly as they are when two receipts left one charge pending, and says it cannot restore it', () => {
      const { r, r2, t } = collided();
      expect(db.prepare('SELECT receipt_id AS r FROM receipt_split_unmatched WHERE transaction_id = ? ORDER BY id').all(t)).toEqual([{ r }, { r: r2 }]);
      const rows = savedRows(t);
      holds(t, GROCERIES);
      expect(savedRows(t)).toEqual(rows);
      match(r, t);
      expect(splitStatus(db, r)).toMatchObject({ state: 'recovering', retry: false, preview: null });
      expect(applyReceiptSplit(db, r, { replace: true })).toEqual({ ok: false, reason: 'recovery_held' });
      expect(db.prepare('SELECT category_id AS c, amount AS a, merchant_id AS m, note AS n FROM receipt_split_before WHERE receipt_id = ? AND kind = ? ORDER BY id').all(r, 'leg'))
        .toEqual(earlier());
    });

    it('keeps two pending charges\' rows apart when both receipts are deleted, instead of reading one as the other', () => {
      const { r, r2, t } = collided();
      db.prepare('DELETE FROM receipts WHERE id IN (?, ?)').run(r, r2);
      expect(savedRows(t)).toHaveLength(3);
      holds(t, GROCERIES);
    });

    it.each([
      ['Undo split', (x: { r2: number }) => undoReceiptSplit(db, x.r2, { decline: true })],
      ['Unmatch', (x: { r2: number }) => unmatchReceipt(db, x.r2)],
      ['Delete receipt', (x: { r2: number }) => db.prepare('DELETE FROM receipts WHERE id = ?').run(x.r2)],
    ])('keeps the earlier split and the replacement on record, and the charge as it is, when the replacement\'s receipt does %s and Ledger starts again', (_n, act) => {
      const x = replaced();
      expect(recoverUnmatchedSplits(db)).toBe(0);
      act(x);
      holds(x.t, GROCERIES);
      holds(x.t, GROCERIES);
    });

    it('journals a replacement whose receipt is corrected so its split no longer fits, through the receipt correction path, and leaves the charge as it is', () => {
      const x = replaced();
      const item = (db.prepare('SELECT id FROM receipt_items WHERE receipt_id = ? ORDER BY id').get(x.r2) as { id: number }).id;
      db.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE id = ?").run(SUPPLIES, item);
      autoSplitSoon(db, x.r2);
      expect(db.prepare('SELECT split_json AS j FROM receipt_matches WHERE receipt_id = ?').get(x.r2)).toEqual({ j: null });
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_unmatched WHERE receipt_id = ?').get(x.r2)).toEqual({ n: 1 });
      holds(x.t, GROCERIES);
    });

    const putLegNoteBack = (t: number) => {
      const leg = db.prepare('SELECT id, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').get(t) as { id: number; note: string };
      db.prepare("UPDATE transaction_splits SET note = 'x' WHERE id = ?").run(leg.id);
      db.prepare('UPDATE transaction_splits SET note = ? WHERE id = ?').run(leg.note, leg.id);
    };

    // The older app edits with plain writes, so these run as plain SQL, before the receipt link is removed and after.
    it.each([
      ['while the receipt was still matched', true],
      ['after the older Unmatch', false],
    ])('leaves a charge as the household has it when a leg note was changed and put back %s', (_n, whileMatched) => {
      const r = receipt({ total: 22, tax: 2, lines: [{ d: 'SHOES', amount: 8, category: KIDS }, { d: 'PAPER', amount: 12, category: SUPPLIES }] });
      const t = charge(22);
      match(r, t);
      expect(applyReceiptSplit(db, r)).toEqual({ ok: true, kind: 'split' });
      const before = legsOf(t);
      if (whileMatched) putLegNoteBack(t);
      db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r);
      if (!whileMatched) putLegNoteBack(t);
      expect(legsOf(t)).toEqual(before);
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(before);
      expect(count('receipt_split_before')).toBe(0);
    });

    it.each([
      ['while the receipt was still matched', true],
      ['after the older Unmatch', false],
    ])('leaves a charge as the household has it when its category was changed and the receipt\'s own category put back %s', (_n, whileMatched) => {
      const { r, t } = rolledBack(whileMatched);
      const put = (): void => {
        db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(SUPPLIES, t);
        db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(GROCERIES, t);
      };
      if (whileMatched) { put(); db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r); } else put();
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(txn(t).c).toBe(GROCERIES);
      expect(legsOf(t)).toEqual([]);
      expect(count('receipt_split_before')).toBe(0);
    });

    it.each([
      ['while the receipt was still matched', true],
      ['after the older Unmatch', false],
    ])('gives the earlier split back, keeping the note, when only the charge\'s note was saved (the same category and amount rewritten) %s', (_n, whileMatched) => {
      const { r, t } = rolledBack(whileMatched);
      const t0 = db.prepare('SELECT category_id AS c, amount AS a FROM transactions WHERE id = ?').get(t) as { c: number; a: number };
      const save = (): void => { db.prepare("UPDATE transactions SET category_id = ?, amount = ?, note = 'bought for the school' WHERE id = ?").run(t0.c, t0.a, t); };
      if (whileMatched) { save(); db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r); } else save();
      expect(recoverUnmatchedSplits(db)).toBe(1);
      expect(legsOf(t)).toEqual(earlier());
      expect(txn(t).c).toBeNull();
      expect(db.prepare('SELECT note FROM transactions WHERE id = ?').get(t)).toEqual({ note: 'bought for the school' });
    });

    it('keeps both saved allocations when the household edits a charge that holds a pending record and a live replacement, through Undo and a recovery pass', () => {
      const x = replaced();
      const rows = savedRows(x.t);
      db.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(SUPPLIES, x.t);
      receiptEdited(db, x.t);
      expect(savedRows(x.t)).toEqual(rows);
      undoReceiptSplit(db, x.r2, { decline: true });
      expect(recoverUnmatchedSplits(db)).toBe(0);
      expect(savedRows(x.t)).toEqual(rows);
      expect(txn(x.t).c).toBe(SUPPLIES);
      expect(count('receipt_split_unmatched')).toBe(2);
    });

    it('tells the person when Undo or Unmatch left a held charge as it is', () => {
      const x = replaced();
      expect(leavesChargeHeld(db, x.r2)).toBe(true);
      expect(leavesChargeHeld(db, x.r)).toBe(false);
    });

    // The layout an earlier build left: rows already keyed, but still cascading on the receipt, and the pending table unique on the charge alone.
    const keyedLegacy = (): void => {
      db.exec(`
        DROP TRIGGER receipt_split_unmatched_keep; DROP TRIGGER receipt_split_before_receipt_deleted; DROP TRIGGER receipt_split_pending_edit_legs_u; DROP TRIGGER receipt_split_pending_edit_legs_d; DROP TRIGGER receipt_split_pending_edit_legs_i; DROP TRIGGER receipt_split_pending_edit_txn;
        ALTER TABLE receipt_split_unmatched RENAME TO unmatched_now; ALTER TABLE receipt_split_before RENAME TO before_now;
        CREATE TABLE receipt_split_before (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER REFERENCES receipts(id) ON DELETE CASCADE, transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, category_id INTEGER NOT NULL REFERENCES categories(id), merchant_id INTEGER REFERENCES merchants(id), amount REAL NOT NULL DEFAULT 0, note TEXT);
        INSERT INTO receipt_split_before SELECT * FROM before_now;
        CREATE TABLE receipt_split_unmatched (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
          transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE, split_json TEXT NOT NULL);
        INSERT INTO receipt_split_unmatched SELECT * FROM unmatched_now;
        DROP TABLE before_now; DROP TABLE unmatched_now;
      `);
    };

    it('leaves rows no charge was ever recorded for unowned when an already keyed table is rebuilt, whatever is matched and split since', () => {
      const { r, t } = rolledBack();
      db.prepare('UPDATE receipt_split_before SET transaction_id = NULL').run();
      db.prepare('DELETE FROM receipt_split_unmatched').run();
      const later = charge(22, { category: GROCERIES });
      match(r, later);
      applyReceiptSplit(db, r, { replace: true });
      db.prepare('UPDATE receipt_split_before SET transaction_id = NULL WHERE transaction_id = ?').run(later);
      keyedLegacy();
      migrateReceiptSplits(db);
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_split_before WHERE transaction_id IS NULL').get()).toEqual({ n: 3 });
      expect(legsOf(t)).not.toEqual(earlier());
    });

    it('commits the charge key, the one-time tying and the triggers together, so a stop in between leaves the old layout to start again from', () => {
      const { t } = rolledBack();
      legacyShape();
      db.exec('CREATE TABLE receipt_split_unmatched_new (x INTEGER)');
      db.exec('ALTER TABLE receipt_split_unmatched RENAME TO u_old; CREATE TABLE receipt_split_unmatched (receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE, transaction_id INTEGER NOT NULL, split_json TEXT NOT NULL); INSERT INTO receipt_split_unmatched SELECT * FROM u_old; DROP TABLE u_old');
      expect(() => migrateReceiptSplits(db)).toThrow();
      const cols = (db.prepare('PRAGMA table_info(receipt_split_before)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).not.toContain('transaction_id');
      db.exec('DROP TABLE receipt_split_unmatched_new');
      migrateReceiptSplits(db);
      expect(db.prepare('SELECT DISTINCT transaction_id AS t FROM receipt_split_before').all()).toEqual([{ t }]);
    });

    it('replaces the old one-record-per-charge constraint so a second receipt\'s pending record never overwrites the first', () => {
      const { r, t } = rolledBack();
      keyedLegacy();
      migrateReceiptSplits(db);
      const r2 = receipt({ total: 22, tax: 2, lines });
      match(r2, t);
      db.prepare("UPDATE receipt_matches SET split_json = '{\"kind\":\"split\"}', split_kind = 'split' WHERE receipt_id = ?").run(r2);
      db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r2);
      expect(db.prepare('SELECT receipt_id AS r FROM receipt_split_unmatched WHERE transaction_id = ? ORDER BY id').all(t)).toEqual([{ r }, { r: r2 }]);
    });

    it('tells the person why the charge cannot be split yet, and writes nothing, while the earlier split waits to be given back', () => {
      const { r, t } = rolledBack();
      match(r, t);
      expect(splitStatus(db, r)).toMatchObject({ state: 'recovering', retry: true, preview: null, pickItems: [] });
      expect(applyReceiptSplit(db, r)).toEqual({ ok: false, reason: 'recovery_pending' });
      expect(stageOf(db, r)).toEqual({ stage: 'needs', reason: 'split_recovering' });
      expect(count('receipt_split_unmatched')).toBe(1);
    });

    it('writes nothing for an Unmatch that put the charge back itself', () => {
      const r = receipt({ total: 22, tax: 2, lines });
      const t = charge(22);
      saveSplits(t, [{ categoryId: KIDS, amount: 10, note: 'school shoes' }, { categoryId: SUPPLIES, amount: 12, note: 'paper' }], null);
      earlier();
      db.prepare("UPDATE transaction_splits SET merchant_id = (SELECT id FROM merchants WHERE name = 'Sam Club') WHERE transaction_id = ? AND category_id = ?").run(t, KIDS);
      match(r, t);
      applyReceiptSplit(db, r, { replace: true });
      unmatchReceipt(db, r);
      expect(legsOf(t)).toEqual(earlier());
      expect(count('receipt_split_unmatched')).toBe(0);
      expect(count('receipt_split_before')).toBe(0);
    });
  });
});

describe('the Review item a split opens', () => {
  const twoParts = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];

  it('keeps a household member\'s note and assignee on a Review row that already exists, reopens a resolved one, and Undo does not close it', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note, flagged_by) VALUES (?, 'resolved', 'manual', 'checked with Sam', 1)").run(t);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(parts(t)).toHaveLength(2);
    expect(reviewRow(t)).toEqual({ status: 'open', reason: 'manual', note: 'checked with Sam', by: 1 });
    unmatchReceipt(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open', note: 'checked with Sam' });
  });

  it('closes only its own Review item: one a person took over or reopened stays open', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open', reason: 'auto_low_confidence', note: 'Split by receipt items' });
    // A household member resolves it, then flags the charge again with their own reason.
    reviewTakenOver(db, t);
    db.prepare("UPDATE transaction_reviews SET status = 'open', reason = 'manual', flagged_by = 1, note = 'recheck' WHERE transaction_id = ?").run(t);
    unmatchReceipt(db, r);
    expect(parts(t)).toEqual([]);
    expect(reviewRow(t)).toMatchObject({ status: 'open', reason: 'manual', note: 'recheck' });
  });

  it('does not close a Review item another writer re-flagged, even if nobody told the receipt', async () => {
    const r = receipt({ total: 22, tax: 2, lines: twoParts });
    const t = charge(22, { category: KIDS, confidence: 0.6 });
    match(r, t);
    await autoSplitReceipt(db, r);
    db.prepare("UPDATE transaction_reviews SET reason = 'manual', flagged_by = 1, note = 'looks odd' WHERE transaction_id = ?").run(t);
    unmatchReceipt(db, r);
    expect(reviewRow(t)).toMatchObject({ status: 'open', reason: 'manual', note: 'looks odd' });
  });
});

describe('work that is still waiting for the model', () => {
  const lines = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15 }];
  const thinking = async (): Promise<() => void> => {
    let release!: () => void;
    model.hold = new Promise<void>((resolve) => { release = resolve; });
    return release;
  };

  it('saves nothing after the switch is turned off while the model was thinking', async () => {
    useModel([['GROCERIES BAG', GROCERIES]]);
    const release = await thinking();
    const r = receipt({ total: 22, tax: 2, lines });
    const t = charge(22);
    match(r, t);
    const run = autoSplitReceipt(db, r);
    await vi.waitFor(() => expect(model.asked).toHaveLength(1));
    setConfig(db, SPLIT_AUTO_KEY, '0');
    release();
    await run;
    expect(parts(t)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_items WHERE receipt_id = ? AND category_id IS NOT NULL').get(r)).toEqual({ n: 1 });
  });

  it('does not carry work begun for an earlier match over to the charge the receipt was matched to next, or keep its model answer', async () => {
    useModel([['GROCERIES BAG', KIDS]]);
    const release = await thinking();
    const r = receipt({ total: 22, tax: 2, lines });
    const first = charge(22);
    const second = charge(22);
    match(r, first);
    const run = autoSplitReceipt(db, r);
    await vi.waitFor(() => expect(model.asked).toHaveLength(1));
    unmatchReceipt(db, r);
    match(r, second);
    model.answer = new Map([['GROCERIES BAG', GROCERIES]]);
    const queued = autoSplitReceipt(db, r);
    release();
    await Promise.all([run, queued]);
    expect(model.asked).toHaveLength(2);
    expect(parts(first)).toEqual([]);
    // The first reply said KIDS; only the reply for the charge now matched may be used.
    expect(parts(second).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
  });
});

describe('one path for categories when a receipt is read', () => {
  it('uses the store\'s memory before asking the model, and sends the household\'s past corrections with the rest', async () => {
    const { resolveItemCategories } = await import('../src/services/receiptSplit.js');
    const { verifiedVision } = await import('../src/services/receiptAi.js');
    useModel([['LEGO SET', KIDS]]);
    db.prepare('INSERT INTO receipt_item_memory (store_key, item_key, category_id) VALUES (?, ?, ?)').run('target', itemKey('DOVE DEO STICK'), SUPPLIES);
    db.prepare('INSERT INTO category_feedback (transaction_id, description, amount, corrected_category_id, kind) VALUES (NULL, ?, 9.99, ?, ?)').run('PAST BOARD GAME', KIDS, 'correction');
    const r = receipt({ total: 17, lines: [{ d: 'DOVE DEO STICK', amount: 5 }, { d: 'LEGO SET', amount: 12 }] });
    expect(await resolveItemCategories(db, r, await verifiedVision(db))).toBe(true);
    expect(model.asked).toHaveLength(1);
    expect(model.asked[0]).not.toContain('DOVE DEO STICK');
    expect(model.asked[0]).toContain('PAST BOARD GAME');
    expect(db.prepare('SELECT description AS d, category_id AS c, category_source AS s FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(r))
      .toEqual([{ d: 'DOVE DEO STICK', c: SUPPLIES, s: 'remembered' }, { d: 'LEGO SET', c: KIDS, s: 'ai' }]);
  });
});
