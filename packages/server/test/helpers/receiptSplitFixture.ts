import Database from 'better-sqlite3';
import { migrateReceipts } from '../../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../../src/db/migrate-receipt-matching.js';
import { migrateReceiptItemMemory } from '../../src/db/migrate-receipt-item-memory.js';
import { computeParts, readLines, type ItemRow, type Parts, type ReceiptFacts, type TaxShare } from '../../src/services/receiptSplitMath.js';

// Shared harness for the receipt-split tests: a database with the real receipt tables and three
// household categories, receipts and charges written the way the reader and a bank import write them.
// Stores, items and amounts are made up.

export const SUPPLIES = 1;
export const GROCERIES = 2;
export const KIDS = 3;

export function fixture(): Database.Database {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, last_four TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE merchants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
      date TEXT NOT NULL, description TEXT NOT NULL, amount REAL NOT NULL
    );
    CREATE TABLE categories (id INTEGER PRIMARY KEY, type TEXT NOT NULL DEFAULT 'expense', group_name TEXT, sub_name TEXT, display_name TEXT);
    INSERT INTO categories (id, type, group_name, sub_name, display_name) VALUES
      (1, 'expense', 'Daily Living', 'Personal Supplies', 'Personal Supplies'),
      (2, 'expense', 'Food', 'Groceries', 'Groceries'),
      (3, 'expense', 'Children', 'Toys', 'Toys');
  `);
  migrateReceipts(d);
  migrateReceiptMatching(d);
  migrateReceiptItemMemory(d);
  return d;
}

export interface Line { d: string; amount: number; taxed?: boolean | null; category?: number; source?: 'typed' | 'ai' }

export function receipt(db: Database.Database, o: { store?: string; total: number | null; subtotal?: number | null; tax?: number | null; tip?: number | null; cardCharge?: number | null; refund?: boolean; lines: Line[] }): number {
  const id = Number(db.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, subtotal, tax, tip, card_charge, card_last_four, tender, is_refund)
    VALUES ('open', 'read', ?, '2026-12-18', ?, ?, ?, ?, ?, '4416', 'card', ?)
  `).run(o.store ?? 'Target', o.total, o.subtotal ?? null, o.tax ?? null, o.tip ?? null, o.cardCharge ?? null, o.refund ? 1 : 0).lastInsertRowid);
  o.lines.forEach((l, i) => db.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, amount, taxed, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'builtin')
  `).run(id, i, l.d, l.amount, l.taxed === undefined || l.taxed === null ? null : l.taxed ? 1 : 0, l.category ?? null, l.category ? (l.source ?? 'typed') : null));
  return id;
}

/**
 * The split of a charge against a stored receipt as [category, amount] pairs, signed like the charge; null when the lines cannot
 * account for it. A refund receipt's amounts are read as positive, since its credit is what they add up to.
 */
export function splitOf(db: Database.Database, receiptId: number, charge: number, mode: TaxShare = 'taxed'): [number, number][] | null {
  const raw = db.prepare('SELECT id, store_name, total, subtotal, tax, tip, card_charge, is_refund FROM receipts WHERE id = ?').get(receiptId) as ReceiptFacts & { is_refund: number };
  const stored = (db.prepare('SELECT id, description, quantity, amount, taxed, category_id, category_source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(receiptId) as Omit<ItemRow, 'after_subtotal'>[])
    .map((row) => ({ ...row, after_subtotal: 0 }));
  const refund = raw.is_refund === 1 || (raw.card_charge ?? raw.total ?? 0) < 0;
  const abs = (n: number | null): number | null => (n === null ? null : Math.abs(n));
  const receiptFacts: ReceiptFacts = { ...raw, total: abs(raw.total), subtotal: abs(raw.subtotal), tax: abs(raw.tax), tip: abs(raw.tip), card_charge: abs(raw.card_charge) };
  const rows = refund && stored.reduce((s, r) => s + r.amount, 0) < 0 ? stored.map((r) => ({ ...r, amount: -r.amount })) : stored;
  const lines = readLines(db, receiptFacts, rows);
  const items = lines.items.map((i) => ({ ...i, categoryId: i.categoryId as number }));
  const parts: Parts | null = computeParts(Math.abs(charge), { items, couponsC: lines.couponsC, lateFeesC: lines.lateFeesC }, receiptFacts, mode);
  const sign = charge < 0 ? -1 : 1;
  return parts && parts.map((p) => [p.categoryId, (sign * Math.round(p.amount * 100)) / 100]);
}

export const sum = (xs: number[]): number => Math.round(xs.reduce((s, x) => s + x, 0) * 100) / 100;
