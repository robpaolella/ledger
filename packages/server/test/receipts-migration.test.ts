import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrate.js';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';
import { migrateReceiptAfterSubtotal } from '../src/db/migrate-receipt-after-subtotal.js';

// Intent (LEDG-41, receipt-storage): the receipt tables arrive by additive migrations that are safe on
// a v1.0.2 database and on a new one, and a link records the transaction's earlier state for undo.
// The wider "nothing in a v1.0.2 database is lost" check lives in v102-upgrade.test.ts, which already
// runs this migration as part of the chain.
const FIXTURE = path.join(__dirname, 'fixtures', 'v1.0.2', 'ledger.db');
const NEW_TABLES = ['receipts', 'receipt_files', 'receipt_fields', 'receipt_items', 'account_card_numbers', 'receipt_matches', 'receipt_card_evidence', 'receipt_card_refusals'];

let tmpDir: string | undefined;
afterEach(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

function v102Copy(): Database.Database {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-migration-'));
  const file = path.join(tmpDir, 'ledger.db');
  fs.copyFileSync(FIXTURE, file);
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  return db;
}

const tables = (db: Database.Database) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);

// The full startup chain can take over Vitest's default 5s on a busy machine.
describe('receipt tables', { timeout: 60_000 }, () => {
  it('are created on a v1.0.2 database, empty, and a second boot changes nothing', () => {
    const db = v102Copy();
    try {
      expect(NEW_TABLES.filter((t) => tables(db).includes(t))).toEqual([]);
      runMigrations(db);
      for (const t of NEW_TABLES) expect(tables(db), t).toContain(t);
      for (const t of NEW_TABLES) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 });
      const schema = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'receipt%' OR name LIKE 'idx_receipt%' OR name = 'account_card_numbers' ORDER BY name").all();
      const first = schema();
      runMigrations(db);
      expect(schema()).toEqual(first);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });

  it('are created on a brand-new database', async () => {
    // db/index.ts builds the core tables of a new install when it opens the file.
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipts-fresh-'));
    process.env.DATABASE_PATH = path.join(fresh, 'new.db');
    try {
      const { sqlite } = await import('../src/db/index.js');
      runMigrations(sqlite);
      runMigrations(sqlite);
      for (const t of NEW_TABLES) expect(tables(sqlite), t).toContain(t);
    } finally { fs.rmSync(fresh, { recursive: true, force: true }); }
  });

  it('keep a link with the transaction\'s earlier state, and deleting the transaction frees only the receipt', () => {
    const db = v102Copy();
    try {
      runMigrations(db);
      const account = (db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get() as { id: number }).id;
      const txn = Number(db.prepare("INSERT INTO transactions (account_id, date, description, amount, category_id) VALUES (?, '2026-12-19', 'TARGET 1234', 25.7, NULL)").run(account).lastInsertRowid);
      const receipt = Number(db.prepare("INSERT INTO receipts (store_name, total) VALUES ('TARGET', 25.7)").run().lastInsertRowid);
      const before = JSON.stringify({ categoryId: null, splits: [{ categoryId: 3, amount: 5 }], note: 'earlier note' });
      db.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, matched_by, before_json) VALUES (?, ?, 'auto', ?)").run(receipt, txn, before);
      db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(account, '7733');

      expect((db.prepare('SELECT before_json FROM receipt_matches WHERE receipt_id = ?').get(receipt) as { before_json: string }).before_json).toBe(before);
      expect(() => db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(account, '7733')).toThrow(); // one row per account and number
      expect(() => db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(account, '77')).toThrow();

      db.prepare('DELETE FROM transactions WHERE id = ?').run(txn);
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipts').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM account_card_numbers').get()).toEqual({ n: 1 });
    } finally { db.close(); }
  });

  it('are removed with their receipt: files, fields and items go, the person who uploaded stays', () => {
    const db = v102Copy();
    try {
      runMigrations(db);
      const user = (db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number }).id;
      const receipt = Number(db.prepare('INSERT INTO receipts (uploaded_by) VALUES (?)').run(user).lastInsertRowid);
      db.prepare("INSERT INTO receipt_files (receipt_id, sha256, kind, bytes) VALUES (?, ?, 'jpeg', 10)").run(receipt, 'a'.repeat(64));
      db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'total', 'typed')").run(receipt);
      db.prepare('INSERT INTO receipt_items (receipt_id, position, description, amount) VALUES (?, 0, ?, 5)').run(receipt, 'Milk');
      expect(() => db.prepare("INSERT INTO receipt_files (receipt_id, sha256, kind, bytes) VALUES (?, ?, 'jpeg', 10)").run(receipt, 'a'.repeat(64))).toThrow(); // one stored file per fingerprint
      db.prepare('DELETE FROM receipts WHERE id = ?').run(receipt);
      for (const t of ['receipt_files', 'receipt_fields', 'receipt_items']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 2 });
    } finally { db.close(); }
  });

  // The two tests below need only the tables the receipt migrations point at, so they skip the full
  // startup chain, whose synchronous work already fills most of this file's time budget.
  const small = (): Database.Database => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY);
      CREATE TABLE categories (id INTEGER PRIMARY KEY);
      CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, last_four TEXT);
      CREATE TABLE transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id), date TEXT, description TEXT, amount REAL);
      INSERT INTO accounts (id, name, last_four) VALUES (1, 'Sample Visa', '4416');
    `);
    return db;
  };

  it('add the matching columns and tables to a database storage already migrated, without touching its receipts (LEDG-49 rule 10)', () => {
    const db = small();
    try {
      migrateReceipts(db); // the database as storage's own migration left it: no brand or wallet column, no evidence tables
      expect((db.pragma('table_info(receipts)') as { name: string }[]).map((c) => c.name)).not.toContain('card_brand');
      const id = Number(db.prepare("INSERT INTO receipts (store_name, total, card_last_four) VALUES ('TARGET', 25.7, '7733')").run().lastInsertRowid);

      migrateReceiptMatching(db);
      migrateReceiptMatching(db);
      migrateReceipts(db);
      expect(db.prepare('SELECT store_name, total, card_last_four, card_brand, wallet FROM receipts WHERE id = ?').get(id))
        .toEqual({ store_name: 'TARGET', total: 25.7, card_last_four: '7733', card_brand: null, wallet: null });
      expect(tables(db)).toEqual(expect.arrayContaining(['receipt_card_evidence', 'receipt_card_refusals']));
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });

  it('add the fee position to a receipt row stored before it existed, leave the row and its linked charge as they were, and a second boot changes nothing', () => {
    const db = small();
    try {
      db.exec('CREATE TABLE merchants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
      migrateReceipts(db);
      migrateReceiptMatching(db);
      expect((db.pragma('table_info(receipt_items)') as { name: string }[]).map((c) => c.name)).not.toContain('after_subtotal');
      const txn = Number(db.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (1, '2026-12-19', 'TARGET', 25.7)").run().lastInsertRowid);
      const receipt = Number(db.prepare("INSERT INTO receipts (store_name, total, subtotal, card_last_four) VALUES ('TARGET', 25.7, 24, '4416')").run().lastInsertRowid);
      db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, taxed) VALUES (?, 0, 'SERVICE FEE', 4, NULL)").run(receipt);
      db.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, before_json) VALUES (?, ?, '{}')").run(receipt, txn);

      migrateReceiptAfterSubtotal(db);
      expect(db.prepare('SELECT after_subtotal FROM receipt_items WHERE receipt_id = ?').all(receipt)).toEqual([{ after_subtotal: 0 }]);
      // A fee stored below the subtotal after the first boot must survive the next one.
      db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, taxed, after_subtotal) VALUES (?, 1, 'CARD PROCESSING FEE', 2, NULL, 1)").run(receipt);
      migrateReceiptAfterSubtotal(db);
      expect(db.prepare('SELECT description, amount, taxed, after_subtotal FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(receipt))
        .toEqual([{ description: 'SERVICE FEE', amount: 4, taxed: null, after_subtotal: 0 }, { description: 'CARD PROCESSING FEE', amount: 2, taxed: null, after_subtotal: 1 }]);
      expect(db.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receipt)).toEqual({ transaction_id: txn });
      expect(db.prepare('SELECT amount, description FROM transactions WHERE id = ?').get(txn)).toEqual({ amount: 25.7, description: 'TARGET' });
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally { db.close(); }
  });

  it('drop a receipt\'s card evidence with its match however the match goes: unmatch, deleted transaction or deleted receipt', () => {
    const db = small();
    try {
      migrateReceipts(db);
      migrateReceiptMatching(db);
      const link = (): { receipt: number; txn: number } => {
        const txn = Number(db.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (1, '2026-12-19', 'TARGET', 25.7)").run().lastInsertRowid);
        const receipt = Number(db.prepare("INSERT INTO receipts (store_name, total) VALUES ('TARGET', 25.7)").run().lastInsertRowid);
        db.prepare("INSERT INTO receipt_matches (receipt_id, transaction_id, matched_by, before_json) VALUES (?, ?, 'auto', '{}')").run(receipt, txn);
        db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, how) VALUES (?, 1, '6650', 'auto')").run(receipt);
        return { receipt, txn };
      };
      const evidence = () => (db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get() as { n: number }).n;
      const a = link(); db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(a.receipt); expect(evidence()).toBe(0);
      const b = link(); db.prepare('DELETE FROM transactions WHERE id = ?').run(b.txn); expect(evidence()).toBe(0);
      const c = link(); db.prepare('DELETE FROM receipts WHERE id = ?').run(c.receipt); expect(evidence()).toBe(0);
      const d = link(); // a valid linked receipt: only the method can make this row refuse
      db.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(d.receipt);
      expect(() => db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, how) VALUES (?, 1, '6650', 'guess')").run(d.receipt)).toThrow(/CHECK/);
    } finally { db.close(); }
  });
});
