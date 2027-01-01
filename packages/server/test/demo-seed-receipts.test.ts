import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { seedReceipts } from '../src/db/demo-seed/receipts.js';
import type { Helpers } from '../src/db/demo-seed/helpers.js';
import type { PeopleAccounts } from '../src/db/demo-seed/people-accounts.js';

// Intent (LEDG-41, receipt-storage): the demo seed holds synthetic receipts in the Receipts inbox, with
// drawn pictures in a receipts folder, one unreadable receipt, one set aside, and a learned card number.
let dir: string | undefined;
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });

async function seeded() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-demo-receipts-'));
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name);
    CREATE TABLE categories (id INTEGER PRIMARY KEY, group_name, sub_name);
    CREATE TABLE transactions (id INTEGER PRIMARY KEY);
    INSERT INTO users VALUES (1, 'john'), (2, 'jane');
    INSERT INTO accounts VALUES (10, 'Visa');
    INSERT INTO categories VALUES (5, 'Daily Living', 'Groceries'), (6, 'Daily Living', 'Personal Supplies');
  `);
  migrateReceipts(db);
  const count = await seedReceipts({ db, today: '2026-12-27' } as unknown as Helpers, { johnId: 1, janeId: 2, jVisa: 10 } as unknown as PeopleAccounts, path.join(dir, 'receipts'));
  return { db, count, root: path.join(dir, 'receipts') };
}

describe('demo seed receipts', () => {
  it('adds a mixed inbox of synthetic receipts with item categories and a learned card number', async () => {
    const { db, count } = await seeded();
    expect(count).toBe(4);
    expect(db.prepare("SELECT store_name, state, read_status, total, card_last_four FROM receipts ORDER BY id").all()).toEqual([
      { store_name: 'TARGET', state: 'open', read_status: 'read', total: 25.7, card_last_four: '7733' },
      { store_name: 'PUBLIX', state: 'open', read_status: 'read', total: 10.98, card_last_four: '4412' },
      { store_name: null, state: 'open', read_status: 'unreadable', total: null, card_last_four: null },
      { store_name: 'MAPLE HARDWARE', state: 'aside', read_status: 'read', total: 6.94, card_last_four: '7733' },
    ]);
    expect(db.prepare('SELECT description, category_id, category_source FROM receipt_items WHERE receipt_id = 1 ORDER BY position').all()).toEqual([
      { description: 'DOVE DEO STICK', category_id: 6, category_source: 'remembered' },
      { description: 'GG SHRD CHEDDAR', category_id: 5, category_source: 'ai' },
      { description: 'GG 2% MILK GAL', category_id: 5, category_source: 'ai' },
      { description: 'BLD BLOCKS SET', category_id: null, category_source: null },
    ]);
    expect(db.prepare('SELECT account_id, last_four FROM account_card_numbers').all()).toEqual([{ account_id: 10, last_four: '4410' }]);
  });

  it('writes a readable picture and reduced copy for every receipt', async () => {
    const { db, root } = await seeded();
    const rows = db.prepare('SELECT sha256 FROM receipt_files').all() as { sha256: string }[];
    expect(rows).toHaveLength(4);
    for (const { sha256 } of rows) {
      const meta = await sharp(path.join(root, sha256.slice(0, 2), `${sha256}.png`)).metadata();
      expect(meta.width).toBe(520);
      expect(fs.existsSync(path.join(root, sha256.slice(0, 2), `${sha256}.preview.jpg`))).toBe(true);
    }
  });
});
