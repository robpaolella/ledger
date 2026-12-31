import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';
import { migrateReceiptSplits } from '../src/db/migrate-receipt-splits.js';

// Intent (LEDG-41 receipt-splits, "split a matched charge by its receipt's items"): a matched charge
// is split by the receipt's items; each item's category comes from item memory for that store, then
// the optional local model, else waits for a person's pick; tax is shared over taxed items; parts equal
// the charge; a person's own category or split is never overwritten; Unmatch takes back exactly what the
// receipt made. The worked examples are the plan card's. Stores, items and amounts are made up. The
// only stand-in is the local model, which is the outside boundary of the categorizing step.

const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', () => ({
  get sqlite() { return handle.current; },
  get db() { return drizzle(handle.current as never); },
}));

const model = vi.hoisted(() => ({
  on: false,
  asked: [] as { items: { key: number; description: string; amount: number }[]; examples: string[] }[],
  answer: new Map<string, number>(),
}));
vi.mock('../src/services/receiptAi.js', () => ({
  verifiedVision: async () => (model.on ? { baseUrl: 'http://127.0.0.1:1', model: 'stand-in', timeoutMs: 1000 } : null),
  categorizeItems: async (_s: unknown, _c: unknown, _store: unknown, items: { key: number; description: string; amount: number }[], examples: string[] = []) => {
    model.asked.push({ items, examples });
    const out = new Map<number, number>();
    for (const i of items) { const c = model.answer.get(i.description); if (c) out.set(i.key, c); }
    return out;
  },
}));

import { attachReceipt, stageOf, unmatchReceipt } from '../src/services/receiptMatch.js';
import {
  SPLIT_AUTO_KEY, TAX_SHARE_KEY, applyReceiptSplit, autoSplitReceipt, computeParts, itemKey, learnFromCorrection, pickItemCategory,
  splitStatus, sweepReceiptSplits, undoReceiptSplit, type SplitItem,
} from '../src/services/receiptSplit.js';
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

interface Line { d: string; amount: number; taxed?: boolean | null; category?: number; source?: 'typed' | 'ai' }

function receipt(o: { store?: string; total: number; tax?: number | null; tip?: number | null; cardCharge?: number | null; lines: Line[] }): number {
  const id = Number(db.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, tax, tip, card_charge, card_last_four, tender)
    VALUES ('open', 'read', ?, '2026-12-18', ?, ?, ?, ?, '4416', 'card')
  `).run(o.store ?? 'Target', o.total, o.tax ?? null, o.tip ?? null, o.cardCharge ?? null).lastInsertRowid);
  o.lines.forEach((l, i) => db.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, amount, taxed, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin')
  `).run(id, i, l.d, l.amount, l.taxed === undefined || l.taxed === null ? null : l.taxed ? 1 : 0, l.category ?? null, l.category ? (l.source ?? 'typed') : null));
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
  db = fixture();
  handle.current = db;
  model.on = false;
  model.asked = [];
  model.answer = new Map();
});
afterEach(() => { vi.useRealTimers(); });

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
      total: 17.6, tax: 1.6,
      lines: [
        { d: 'SHAMPOO', amount: 10, category: SUPPLIES }, { d: 'SHAMPOO COUPON', amount: -2 },
        { d: 'CEREAL', amount: 10, category: GROCERIES }, { d: 'ORDER COUPON', amount: -3 },
      ],
    });
    const t = charge(17.6);
    match(r, t);
    applyReceiptSplit(db, r);
    // pool = 17.60 - 18.00 (items net) ... = -0.40 shared 8:10 -> -0.18, -0.22; parts 7.82 and 9.78
    expect(parts(t).map((p) => [p.c, p.a])).toEqual([[SUPPLIES, 7.82], [GROCERIES, 9.78]]);
    expect(sum(parts(t).map((p) => p.a))).toBe(17.6);
  });

  it('gives leftover cents to the largest part (the first of equals) so the parts always equal the charge', () => {
    const items = [1, 2, 3].map((n): SplitItem & { categoryId: number } => ({ rowId: n, description: `ITEM ${n}`, quantity: 1, net: 3.33, taxed: null, categoryId: n, categorySource: 'typed' }));
    const out = computeParts(10, items, { tax: 0.01, tip: null }, 'taxed')!;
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

  it('writes each part\'s item names as its note', () => {
    const r = receipt({ total: 25.7, tax: 1.7, lines: [...targetLines(true), { d: 'LEGO BOOK', amount: 0.01, taxed: true, category: KIDS }].slice(0, 3) });
    const t = charge(25.7);
    match(r, t);
    applyReceiptSplit(db, r);
    expect(parts(t).map((p) => p.note)).toEqual(['DOVE DEO STICK', 'MILK CHEESE', 'LEGO SET']);
  });
});

describe('where each item\'s category comes from', () => {
  it('uses item memory for that store first, asks the model only about the rest with past corrections, and lands the split in Review', async () => {
    model.on = true;
    model.answer = new Map([['LEGO SET', KIDS], ['DOVE DEO STICK', GROCERIES]]);
    db.prepare('INSERT INTO category_feedback (transaction_id, description, amount, corrected_category_id, kind) VALUES (NULL, ?, 9.99, ?, ?)').run('PAST BOARD GAME', KIDS, 'correction');
    // Remembered at Target; the model would have said otherwise.
    db.prepare('INSERT INTO receipt_item_memory (store_key, item_key, category_id) VALUES (?, ?, ?)').run('target', itemKey('DOVE DEO STICK'), SUPPLIES);
    const r = receipt({ total: 25.7, tax: 1.7, lines: [{ d: 'DOVE DEO STICK 00123456', amount: 5, taxed: true }, { d: 'MILK CHEESE', amount: 7, taxed: false, category: GROCERIES, source: 'typed' }, { d: 'LEGO SET', amount: 12, taxed: true }] });
    const t = charge(25.7);
    match(r, t);
    await autoSplitReceipt(db, r);

    expect(model.asked).toHaveLength(1);
    expect(model.asked[0].items.map((i) => i.description)).toEqual(['LEGO SET']);
    expect(model.asked[0].examples.join('\n')).toContain('PAST BOARD GAME');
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

  it('keeps an item that has no category waiting when the model answers nothing or an unknown category', async () => {
    model.on = true;
    const r = receipt({ total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'MYSTERY ITEM', amount: 15 }] });
    const t = charge(22);
    match(r, t);
    await autoSplitReceipt(db, r);
    expect(model.asked).toHaveLength(1);
    expect(parts(t)).toEqual([]);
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

  it('splits a charge the receipt\'s card line accounts for, and refuses lines that cannot add up to the charge', async () => {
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
    const { autoSplitSoon } = await import('../src/services/receiptSplit.js');
    autoSplitSoon(db, r);
    await vi.waitFor(() => expect(txn(t)).toMatchObject({ c: SUPPLIES, src: 'receipt' }));
    expect(parts(t)).toEqual([]);
    unmatchReceipt(db, r);
    expect(txn(t)).toMatchObject({ c: null, src: null });
  });
});

describe('corrections teach the next receipt', () => {
  it('remembers the items of a re-categorized part for that store, so the next receipt uses it', async () => {
    const r = receipt({ total: 25.7, tax: 1.7, lines: targetLines(true) });
    const t = charge(25.7);
    match(r, t);
    await autoSplitReceipt(db, r);
    const legs = parts(t);
    expect(legs.map((p) => p.note)).toContain('LEGO SET');

    learnFromCorrection(db, t, [{ categoryId: GROCERIES, note: 'LEGO SET' }]);
    const next = receipt({ total: 12, lines: [{ d: 'LEGO SET', amount: 12 }] });
    const t2 = charge(12);
    match(next, t2);
    expect(splitStatus(db, next).items).toMatchObject([{ description: 'LEGO SET', categoryId: GROCERIES, source: 'remembered' }]);
    // Only the corrected part's items are learned: the others keep what they had.
    const other = receipt({ total: 5, lines: [{ d: 'DOVE DEO STICK', amount: 5 }] });
    match(other, charge(5));
    expect(splitStatus(db, other).state).toBe('needs_pick');
  });

  it('learns nothing from a charge no receipt split', () => {
    const t = charge(10, { category: KIDS, confidence: null });
    learnFromCorrection(db, t, [{ categoryId: GROCERIES }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_item_memory').get()).toEqual({ n: 0 });
  });
});
