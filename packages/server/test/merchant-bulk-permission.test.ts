import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import { ACCESS_PRESETS } from '@ledger/shared';

// Merging or deleting a merchant and applying a rule to past transactions change many
// past transactions at once, so they need bulk edit; a rule for new transactions alone
// needs only edit (Robert, 2026-12-22; PRODUCT.md, Member permissions). Every test runs
// on an in-memory copy of a fresh install; data/ is never opened.
const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', async () => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const schema = await import('../src/db/schema.js');
  return {
    get sqlite() { return handle.current; },
    get db() { return drizzle(handle.current as Database.Database, { schema }); },
  };
});
// The real uploads service creates its folder under data/, so it is replaced.
vi.mock('../src/services/uploads.js', () => ({ saveImage: () => '', deleteImage: () => {} }));

const USERS = {
  owner: { userId: 1, role: 'owner' },
  admin: { userId: 2, role: 'admin' },
  everyday: { userId: 10, role: 'member' },
  everything: { userId: 11, role: 'member' },
} as const;
type Who = keyof typeof USERS;
let actingAs: Who = 'owner';

let migrated: Buffer;
let server: Server;
let base = '';

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-merchant-bulk-'));
  process.env.DATABASE_PATH = path.join(dir, 'ledger.db');
  try {
    const real = await vi.importActual<typeof import('../src/db/index.js')>('../src/db/index.js');
    const { runMigrations } = await import('../src/db/migrate.js');
    runMigrations(real.sqlite);
    real.sqlite.pragma('journal_mode = DELETE'); // an in-memory copy can't open a WAL image
    migrated = real.sqlite.serialize();
    real.sqlite.close();
  } finally {
    delete process.env.DATABASE_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = USERS[actingAs]; next(); });
  app.use('/merchants', (await import('../src/routes/merchants.js')).default);
  app.use('/category-rules', (await import('../src/routes/categoryRules.js')).default);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => { server?.close(); });

// Merchant 1 and its duplicate 2 (as two statement spellings leave them), plus
// merchant 3 with one transaction; categories 1 (Groceries) and 2 (Dining).
beforeEach(() => {
  const db = new Database(migrated);
  db.pragma('foreign_keys = ON');
  handle.current = db;
  db.exec(`
    INSERT INTO users (id, username, password_hash, display_name, role) VALUES
      (1, 'sample-owner', 'x', 'John', 'owner'), (2, 'sample-admin', 'x', 'Jane', 'admin'),
      (10, 'sample-everyday', 'x', 'Sam', 'member'), (11, 'sample-everything', 'x', 'Alex', 'member');
    INSERT INTO accounts (id, name, type, classification, owner) VALUES (1, 'Joint Checking', 'checking', 'liquid', 'John');
    INSERT INTO categories (id, group_name, sub_name, display_name, type) VALUES
      (9001, 'Food', 'Groceries', 'Food: Groceries', 'expense'), (9002, 'Food', 'Dining', 'Food: Dining', 'expense');
    INSERT INTO merchants (id, name) VALUES (1, 'Trader Joe''s'), (2, 'TRADER JOES #552'), (3, 'Blue Bottle Coffee');
    INSERT INTO transactions (id, account_id, date, description, amount, category_id, merchant_id) VALUES
      (101, 1, '2026-11-02', 'TRADER JOE''S #552', 84.17, 9002, 1),
      (102, 1, '2026-11-16', 'TRADER JOES #552 SAN JOSE', 61.40, 9002, 2),
      (103, 1, '2026-11-20', 'BLUE BOTTLE COFFEE', 6.50, 9002, 3);
  `);
  const grant = db.prepare('INSERT INTO user_permissions (user_id, permission, granted) VALUES (?, ?, 1)');
  for (const key of ACCESS_PRESETS.everyday.keys) grant.run(USERS.everyday.userId, key);
  for (const key of ACCESS_PRESETS.everything.keys) grant.run(USERS.everything.userId, key);
});

const sqlite = () => handle.current as Database.Database;
const merchantIds = () => (sqlite().prepare('SELECT id FROM merchants ORDER BY id').all() as { id: number }[]).map((m) => m.id);
const txns = () => sqlite().prepare('SELECT id, category_id, merchant_id FROM transactions ORDER BY id').all();
const rules = () => sqlite().prepare('SELECT match_type, pattern, category_id FROM category_rules').all();
const UNCHANGED_TXNS = [
  { id: 101, category_id: 9002, merchant_id: 1 },
  { id: 102, category_id: 9002, merchant_id: 2 },
  { id: 103, category_id: 9002, merchant_id: 3 },
];

async function send(who: Who, method: string, url: string, body?: unknown) {
  actingAs = who;
  const res = await fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as { data?: Record<string, unknown>; requiredPermission?: string } };
}

describe('an Everyday member, who has edit but not bulk edit', () => {
  it('cannot merge merchants', async () => {
    const res = await send('everyday', 'POST', '/merchants/merge', { sourceId: 2, targetId: 1, keepAlias: true });
    expect(res.status).toBe(403);
    expect(res.body.requiredPermission).toBe('transactions.bulk_edit');
    expect(merchantIds()).toEqual([1, 2, 3]);
    expect(txns()).toEqual(UNCHANGED_TXNS);
  });

  it('cannot delete a merchant', async () => {
    const res = await send('everyday', 'DELETE', '/merchants/3');
    expect(res.status).toBe(403);
    expect(res.body.requiredPermission).toBe('transactions.bulk_edit');
    expect(merchantIds()).toEqual([1, 2, 3]);
    expect(txns()).toEqual(UNCHANGED_TXNS);
  });

  it('cannot apply a rule to past transactions', async () => {
    const res = await send('everyday', 'POST', '/category-rules', { matchType: 'merchant', pattern: '1', categoryId: 9001, applyToExisting: true });
    expect(res.status).toBe(403);
    expect(res.body.requiredPermission).toBe('transactions.bulk_edit');
    expect(rules()).toEqual([]);
    expect(txns()).toEqual(UNCHANGED_TXNS);
  });

  it('can still set a rule for new transactions, leaving past ones alone', async () => {
    const res = await send('everyday', 'POST', '/category-rules', { matchType: 'merchant', pattern: '1', categoryId: 9001 });
    expect(res).toEqual({ status: 201, body: { data: { affected: 0 } } });
    expect(rules()).toEqual([{ match_type: 'merchant', pattern: '1', category_id: 9001 }]);
    expect(txns()).toEqual(UNCHANGED_TXNS);
  });
});

describe.each(['owner', 'admin', 'everything'] as const)('someone with bulk edit (%s)', (who) => {
  it('can merge merchants', async () => {
    const res = await send(who, 'POST', '/merchants/merge', { sourceId: 2, targetId: 1, keepAlias: true });
    expect(res).toEqual({ status: 200, body: { data: { merged: true, targetId: 1 } } });
    expect(merchantIds()).toEqual([1, 3]);
    expect(txns()).toEqual([
      { id: 101, category_id: 9002, merchant_id: 1 },
      { id: 102, category_id: 9002, merchant_id: 1 },
      { id: 103, category_id: 9002, merchant_id: 3 },
    ]);
  });

  it('can delete a merchant', async () => {
    expect(await send(who, 'DELETE', '/merchants/3')).toEqual({ status: 200, body: { data: { id: 3 } } });
    expect(merchantIds()).toEqual([1, 2]);
    expect(txns()).toContainEqual({ id: 103, category_id: 9002, merchant_id: null });
  });

  it('can apply a rule to past transactions', async () => {
    const res = await send(who, 'POST', '/category-rules', { matchType: 'merchant', pattern: '1', categoryId: 9001, applyToExisting: true });
    expect(res).toEqual({ status: 201, body: { data: { affected: 1 } } });
    expect(txns()).toEqual([
      { id: 101, category_id: 9001, merchant_id: 1 },
      { id: 102, category_id: 9002, merchant_id: 2 },
      { id: 103, category_id: 9002, merchant_id: 3 },
    ]);
  });
});
