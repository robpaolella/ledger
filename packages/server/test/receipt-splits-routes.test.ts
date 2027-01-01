import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Intent (LEDG-41 receipt-splits): through the real routes, matching a receipt splits the charge by
// its items, a person's pick of an item is remembered per store, correcting a part teaches the next
// receipt, Unmatch and Undo split put the charge back, and only people with Edit transactions change
// any of it. Runs the real routes, auth and migrations on a scratch database; no model is set up.

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipt-splits-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipt-splits-test-secret';

let sqlite: Database.Database;
let server: Server;
let base = '';
const tokens: Record<string, string> = {};
// What these tests read from a receipt's detail; the routes own the full shape.
interface ApiData { stage?: string; reason?: string; split: { state: string; pickItems: { rowId: number }[]; replaces?: boolean } }
let account = 0;
let supplies = 0;
let groceries = 0;

async function call(who: string | null, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { data: ApiData; error?: string; held?: boolean; notice?: string } };
}

function receipt(lines: { d: string; amount: number; category?: number }[], store = 'Sample Mart'): number {
  const id = Number(sqlite.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, tax, card_last_four, tender) VALUES ('open', 'read', ?, '2026-12-18', 22, 2, '4416', 'card')
  `).run(store).lastInsertRowid);
  lines.forEach((l, i) => sqlite.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id, category_source, source) VALUES (?, ?, ?, ?, ?, ?, 'builtin')")
    .run(id, i, l.d, l.amount, l.category ?? null, l.category ? 'typed' : null));
  return id;
}
const charge = (amount = 22, category: number | null = null): number =>
  Number(sqlite.prepare('INSERT INTO transactions (account_id, date, description, bank_description, amount, category_id, categorize_confidence) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run(account, '2026-12-19', 'SAMPLE MART', 'SAMPLE MART', amount, category).lastInsertRowid);
const legs = (t: number) => (sqlite.prepare('SELECT id, category_id AS c, amount AS a, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t) as { id: number; c: number; a: number; note: string | null }[]);
const remembered = () => (sqlite.prepare('SELECT item_key AS k, category_id AS c FROM receipt_item_memory ORDER BY item_key').all() as { k: string; c: number }[]);
// Matches a two-item receipt and waits for the split the route makes.
async function splitCharge(lines = [{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]): Promise<{ r: number; t: number }> {
  const r = receipt(lines);
  const t = charge();
  await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
  await vi.waitFor(() => expect(sqlite.prepare('SELECT split_kind AS k FROM receipt_matches WHERE receipt_id = ?').get(r)).not.toEqual({ k: null }));
  return { r, t };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
  ({ sqlite } = await import('../src/db/index.js'));
  const { runMigrations } = await import('../src/db/migrate.js');
  runMigrations(sqlite);
  const { authenticate } = await import('../src/middleware/auth.js');
  const { getJwtSecret } = await import('../src/utils/jwt.js');
  const addUser = sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES (?, 'x', ?, ?)");
  const grant = sqlite.prepare('INSERT INTO user_permissions (user_id, permission, granted) VALUES (?, ?, 1)');
  for (const [name, role, perms] of [['editor', 'member', ['transactions.edit']], ['viewer', 'member', []], ['bulk', 'member', ['transactions.edit', 'transactions.bulk_edit', 'categories.delete']]] as [string, string, string[]][]) {
    const id = Number(addUser.run(name, name, role).lastInsertRowid);
    for (const p of perms) grant.run(id, p);
    tokens[name] = jwt.sign({ userId: id, username: name, displayName: name, role }, getJwtSecret(), { expiresIn: '1h' });
  }
  account = Number(sqlite.prepare("INSERT INTO accounts (name, last_four, type, classification, owner) VALUES ('Sample Visa', '4416', 'credit', 'liability', 'Sample')").run().lastInsertRowid);
  const cats = sqlite.prepare("SELECT id FROM categories WHERE type = 'expense' ORDER BY id LIMIT 2").all() as { id: number }[];
  [supplies, groceries] = cats.map((c) => c.id);

  const app = express();
  app.use(express.json());
  app.use('/api', authenticate);
  app.use('/api/receipts', (await import('../src/routes/receipts.js')).default);
  app.use('/api/transactions', (await import('../src/routes/transactions.js')).default);
  app.use('/api/categories', (await import('../src/routes/categories.js')).default);
  app.use('/api/reviews', (await import('../src/routes/reviews.js')).default);
  app.use('/api/category-rules', (await import('../src/routes/categoryRules.js')).default);
  app.use('/api/merchants', (await import('../src/routes/merchants.js')).default);
  app.use((await import('../src/middleware/errorHandler.js')).errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  vi.useRealTimers();
  server?.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  sqlite.exec('DELETE FROM receipt_matches; DELETE FROM receipt_item_memory; DELETE FROM receipts; DELETE FROM category_feedback; DELETE FROM transaction_reviews; DELETE FROM transactions;');
  sqlite.prepare("DELETE FROM app_config WHERE key LIKE 'receipts.%'").run();
});

// A split a receipt wrote on a charge that an older Unmatch also left an earlier split pending for: nothing may be rewritten until the next start.
async function heldSplit(): Promise<{ r: number; t: number; shown: ReturnType<typeof legs> }> {
  const { r, t } = await splitCharge();
  const older = receipt([{ d: 'EARLIER', amount: 20, category: groceries }]);
  sqlite.prepare("INSERT INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (?, ?, '{}')").run(older, t);
  return { r, t, shown: legs(t) };
}

describe('Undo split and Unmatch while an earlier split is still held', () => {
  it('Undo split keeps the receipt matched, leaves the charge as it is, and says so instead of the ordinary success', async () => {
    const { r, t, shown } = await heldSplit();
    const res = await call('editor', 'DELETE', `/api/receipts/${r}/split`);
    expect(res.status).toBe(200);
    expect(res.body.held).toBe(true);
    expect(res.body.notice).toMatch(/still matched to this charge, but it no longer splits it/);
    expect(res.body.data.stage).toBe('needs');
    expect(sqlite.prepare('SELECT transaction_id AS t FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ t });
    expect(legs(t)).toEqual(shown);
  });

  it('Unmatch removes the link, leaves the charge as it is, and says the receipt no longer claims it', async () => {
    const { r, t, shown } = await heldSplit();
    const res = await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {});
    expect(res.status).toBe(200);
    expect(res.body.held).toBe(true);
    expect(res.body.notice).toMatch(/no longer claims this charge/);
    expect(sqlite.prepare('SELECT 1 FROM receipt_matches WHERE receipt_id = ?').get(r)).toBeUndefined();
    expect(legs(t)).toEqual(shown);
  });

  it('keeps the saved earlier rows when the household edits the held charge through the transaction route', async () => {
    const { r, t } = await heldSplit();
    sqlite.prepare("INSERT INTO receipt_split_before (receipt_id, transaction_id, kind, category_id, amount) VALUES (?, ?, 'category', ?, 0)").run(r, t, groceries);
    const rows = () => sqlite.prepare('SELECT receipt_id AS r, kind, category_id AS c, amount AS a, note FROM receipt_split_before WHERE transaction_id = ? ORDER BY id').all(t);
    const before = rows();
    expect(before.length).toBeGreaterThan(0);
    expect((await call('editor', 'PUT', `/api/transactions/${t}`, { categoryId: supplies })).status).toBe(200);
    expect(legs(t)).toEqual([]);
    expect(rows()).toEqual(before);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_split_unmatched WHERE transaction_id = ?').get(t)).toEqual({ n: 1 });
  });

  it('explains that a category Ledger is keeping for a charge, or for rows it cannot match to one, stays in use without pointing at a remedy', async () => {
    const { r, t } = await heldSplit();
    const held = Number(sqlite.prepare("INSERT INTO categories (type, group_name, sub_name, display_name, sort_order) VALUES ('expense', 'Fun', 'Held', 'Held', 97)").run().lastInsertRowid);
    sqlite.prepare("INSERT INTO receipt_split_before (receipt_id, transaction_id, kind, category_id, amount) VALUES (?, ?, 'category', ?, 0)").run(r, t, held);
    const res = await call('bulk', 'DELETE', `/api/categories/${held}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/keeping 1 saved earlier category that it may still need/);
    expect(res.body.error).not.toMatch(/move them|deleting the charge|frees/i);
    const loose = Number(sqlite.prepare("INSERT INTO categories (type, group_name, sub_name, display_name, sort_order) VALUES ('expense', 'Fun', 'Loose', 'Loose', 96)").run().lastInsertRowid);
    sqlite.prepare("INSERT INTO receipt_split_before (receipt_id, transaction_id, kind, category_id, amount) VALUES (?, NULL, 'category', ?, 0)").run(r, loose);
    const unidentified = await call('bulk', 'DELETE', `/api/categories/${loose}`);
    expect(unidentified.status).toBe(400);
    expect(unidentified.body.error).toMatch(/keeping 1 saved earlier category .*cannot yet match to a charge/);
    expect(unidentified.body.error).not.toMatch(/deleting the charge|frees/i);
  });

  it('gives no notice when nothing is held', async () => {
    const { r } = await splitCharge();
    const res = await call('editor', 'DELETE', `/api/receipts/${r}/split`);
    expect(res.body).not.toHaveProperty('notice');
  });
});

describe('splitting through the routes', () => {
  it('splits the charge when the receipt is matched, shows the state on the receipt, and Unmatch puts the charge back', async () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge();
    const matched = await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(matched.status).toBe(200);
    await vi.waitFor(() => expect(legs(t).map((l) => [l.c, l.a])).toEqual([[supplies, 5.5], [groceries, 16.5]]));

    const detail = (await call('viewer', 'GET', `/api/receipts/${r}`)).body.data;
    expect(detail.split.state).toBe('applied');
    expect(detail.stage).toBe('matched');

    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(legs(t)).toEqual([]);
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: null });
  });

  it('waits for a pick when an item has no category, remembers the pick for the store, and uses it on the next receipt', async () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15 }]);
    const t = charge();
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    const waiting = (await call('viewer', 'GET', `/api/receipts/${r}`)).body.data;
    expect(waiting).toMatchObject({ stage: 'needs', reason: 'split_pick', split: { state: 'needs_pick' } });
    expect(legs(t)).toEqual([]);

    expect((await call('viewer', 'PUT', `/api/receipts/${r}/items/${waiting.split.pickItems[0].rowId}/category`, { categoryId: groceries })).status).toBe(403);
    expect((await call('editor', 'PUT', `/api/receipts/${r}/items/${waiting.split.pickItems[0].rowId}/category`, { categoryId: 999999 })).status).toBe(400);
    expect((await call('editor', 'PUT', `/api/receipts/${r}/items/${waiting.split.pickItems[0].rowId}/category`, { categoryId: groceries })).status).toBe(200);
    expect(legs(t).map((l) => [l.c, l.a])).toEqual([[supplies, 5.5], [groceries, 16.5]]);

    const next = receipt([{ d: 'Groceries Bag', amount: 20 }]);
    const t2 = charge();
    await call('editor', 'POST', `/api/receipts/${next}/match`, { transactionId: t2 });
    expect(sqlite.prepare('SELECT category_id AS c, categorize_source AS s FROM transactions WHERE id = ?').get(t2)).toEqual({ c: groceries, s: 'receipt' });
  });

  it('teaches the next receipt when a person corrects a part on the transaction', async () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge();
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    const parts = legs(t);
    const edit = await call('editor', 'PUT', `/api/transactions/${t}`, { splits: parts.map((p) => ({ id: p.id, categoryId: groceries, amount: p.a, note: p.note })) });
    expect(edit.status).toBe(200);
    const next = receipt([{ d: 'DEODORANT', amount: 20 }]);
    const t2 = charge();
    await call('editor', 'POST', `/api/receipts/${next}/match`, { transactionId: t2 });
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t2)).toEqual({ c: groceries });
    // The person's edit stands; Unmatch leaves it alone.
    await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {});
    expect(legs(t).map((l) => l.c)).toEqual([groceries, groceries]);
  });

  it('never overwrites a category a person set, until they ask for the receipt\'s split, and Undo split restores it', async () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge(22, supplies);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(legs(t)).toEqual([]);
    const held = (await call('editor', 'GET', `/api/receipts/${r}`)).body.data;
    expect(held.split).toMatchObject({ state: 'handled', replaces: true });

    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(409);
    expect((await call('viewer', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(403);
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);
    expect(legs(t)).toHaveLength(2);

    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(legs(t)).toEqual([]);
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: supplies });
    expect((await call('editor', 'GET', `/api/receipts/${r}`)).body.data.split.state).toBe('declined');
  });

  it('keeps the Split by item automatically switch, readable by everyone and changed only with Edit transactions', async () => {
    expect((await call('viewer', 'GET', '/api/receipts/settings')).body.data).toEqual({ matchAuto: false, splitAuto: true, taxShare: 'taxed' });
    expect((await call('viewer', 'PUT', '/api/receipts/settings', { splitAuto: false })).status).toBe(403);
    expect((await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: 'no' })).status).toBe(400);
    expect((await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: false })).body.data).toMatchObject({ splitAuto: false });

    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge();
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(legs(t)).toEqual([]);
    expect((await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: true })).body.data).toMatchObject({ splitAuto: true });
    await vi.waitFor(() => expect(legs(t)).toHaveLength(2));
  });
});

describe('a person\'s edits through the routes', () => {
  it('keeps a split after its leg gets another merchant or note, a charge amount changes, or the category is set in bulk', async () => {
    const leg = await splitCharge();
    const [first] = legs(leg.t);
    expect((await call('editor', 'PATCH', `/api/transactions/${leg.t}/splits/${first.id}`, { merchant: 'Corner Shop' })).status).toBe(200);
    await call('editor', 'POST', `/api/receipts/${leg.r}/unmatch`, {});
    expect(legs(leg.t).map((l) => l.c)).toEqual([supplies, groceries]);

    const one = await splitCharge([{ d: 'APPLES', amount: 8, category: groceries }, { d: 'BREAD', amount: 12, category: groceries }]);
    expect((await call('editor', 'PUT', `/api/transactions/${one.t}`, { categoryId: groceries, amount: 25 })).status).toBe(200);
    await call('editor', 'POST', `/api/receipts/${one.r}/unmatch`, {});
    expect(sqlite.prepare('SELECT category_id AS c, amount AS a FROM transactions WHERE id = ?').get(one.t)).toEqual({ c: groceries, a: 25 });
  });

  it('teaches the store from the one part a person re-categorizes, and from a bulk category for every item', async () => {
    const { t } = await splitCharge();
    const [deodorant] = legs(t);
    await call('editor', 'PATCH', `/api/transactions/${t}/splits/${deodorant.id}`, { note: 'my own words' });
    expect((await call('editor', 'PATCH', `/api/transactions/${t}/splits/${deodorant.id}`, { categoryId: groceries })).status).toBe(200);
    expect(remembered()).toEqual([{ k: 'deodorant', c: groceries }]);

    const other = await splitCharge([{ d: 'SHAMPOO', amount: 5, category: supplies }, { d: 'CEREAL', amount: 15, category: groceries }]);
    expect((await call('bulk', 'POST', '/api/transactions/bulk-update', { ids: [other.t], updates: { categoryId: supplies } })).status).toBe(200);
    // Shampoo already had the bulk category, so only the cereal changed.
    expect(remembered()).toEqual([{ k: 'cereal', c: supplies }, { k: 'deodorant', c: groceries }]);
  });

  // A line whose category lives only in the store's memory: nothing is stored on the item itself.
  async function memoryOnlyPick(pick: number): Promise<{ t: number }> {
    const { r, t } = await splitCharge();
    const bag = (sqlite.prepare("SELECT id FROM receipt_items WHERE description = 'GROCERIES BAG'").get() as { id: number }).id;
    sqlite.prepare('UPDATE receipt_items SET category_id = NULL, category_source = NULL WHERE id = ?').run(bag);
    sqlite.prepare("INSERT OR REPLACE INTO receipt_item_memory (store_key, item_key, category_id) VALUES ('sample mart', 'groceries bag', ?)").run(groceries);
    expect((await call('editor', 'PUT', `/api/receipts/${r}/items/${bag}/category`, { categoryId: pick })).status).toBe(200);
    return { t };
  }

  it('records a correction when a pick replaces the category the store remembers for the item', async () => {
    const { t } = await memoryOnlyPick(supplies);
    expect(sqlite.prepare('SELECT corrected_category_id AS c, kind FROM category_feedback WHERE transaction_id = ?').all(t)).toEqual([{ c: supplies, kind: 'split_leg' }]);
  });

  it('records no correction when a pick repeats the category the store remembers for the item', async () => {
    const { t } = await memoryOnlyPick(groceries);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM category_feedback WHERE transaction_id = ?').get(t)).toEqual({ n: 0 });
  });

  it('keeps Undo split and Unmatch working after a category or merchant a replaced split used is deleted or merged', async () => {
    const r = receipt([{ d: 'APPLES', amount: 8, category: groceries }, { d: 'BREAD', amount: 12, category: groceries }]);
    const t = charge();
    const extra = Number(sqlite.prepare("INSERT INTO categories (type, group_name, sub_name, display_name, sort_order) VALUES ('expense', 'Fun', 'Games', 'Games', 99)").run().lastInsertRowid);
    const shop = Number(sqlite.prepare("INSERT INTO merchants (name) VALUES ('Merge Source Shop')").run().lastInsertRowid);
    const shop2 = Number(sqlite.prepare("INSERT INTO merchants (name) VALUES ('Merge Target Shop')").run().lastInsertRowid);
    sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, merchant_id) VALUES (?, ?, 10, ?)').run(t, extra, shop);
    sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount) VALUES (?, ?, 12)').run(t, supplies);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);

    const blocked = await call('bulk', 'DELETE', `/api/categories/${extra}`);
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toMatch(/still use it\. Ledger keeps them so Undo split can put them back/);
    expect(blocked.body.error).not.toMatch(/frees them|move them/);
    expect((await call('bulk', 'POST', '/api/merchants/merge', { sourceId: shop, targetId: shop2 })).status).toBe(200);
    expect((await call('bulk', 'DELETE', `/api/merchants/${shop2}`)).status).toBe(200);

    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT category_id AS c, amount AS a, merchant_id AS m FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t))
      .toEqual([{ c: extra, a: 10, m: null }, { c: supplies, a: 12, m: null }]);
    const inUse = await call('bulk', 'DELETE', `/api/categories/${extra}`);
    expect(inUse.status).toBe(400);
    expect(inUse.body.error).toMatch(/1 split legs/);
  });

  it('lets go of the earlier category and leaves the rule\'s result alone when a category rule recategorizes a charge a receipt categorized', async () => {
    const r = receipt([{ d: 'APPLES', amount: 8, category: groceries }, { d: 'BREAD', amount: 12, category: groceries }]);
    const earlier = Number(sqlite.prepare("INSERT INTO categories (type, group_name, sub_name, display_name, sort_order) VALUES ('expense', 'Fun', 'Rules', 'Rules', 98)").run().lastInsertRowid);
    const t = charge(22, earlier);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);
    expect((await call('bulk', 'DELETE', `/api/categories/${earlier}`)).status).toBe(400);
    expect((await call('bulk', 'POST', '/api/category-rules', { matchType: 'contains', pattern: 'SAMPLE MART', categoryId: supplies, applyToExisting: true })).status).toBe(201);
    expect((await call('bulk', 'DELETE', `/api/categories/${earlier}`)).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: supplies });
  });

  const reviewOf = (t: number) => sqlite.prepare('SELECT status, assignee_id AS a FROM transaction_reviews WHERE transaction_id = ?').get(t) as { status: string; a: number | null };
  // A charge that carries the bank's guessed category, which the split replaces and Undo puts back.
  async function guessedCharge(): Promise<{ r: number; t: number }> {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge(22, groceries);
    sqlite.prepare('UPDATE transactions SET categorize_confidence = 0.6 WHERE id = ?').run(t);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await vi.waitFor(() => expect(sqlite.prepare('SELECT split_kind AS k FROM receipt_matches WHERE receipt_id = ?').get(r)).not.toEqual({ k: null }));
    return { r, t };
  }
  const userId = (name: string): number => (sqlite.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;

  it('closes the split\'s own Review item on each Undo, however many times it is made again, through the routes', async () => {
    const { r, t } = await guessedCharge();
    expect(reviewOf(t).status).toBe('open');
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('resolved');
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('resolved');
  });

  it('keeps a Review item the household reassigned through Undo, a second split, Unmatch and picking the same charge again', async () => {
    const { r, t } = await guessedCharge();
    expect((await call('editor', 'PATCH', `/api/reviews/${t}`, { assigneeId: userId('bulk') })).status).toBe(200);
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t)).toEqual({ status: 'open', a: userId('bulk') });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    sqlite.prepare('DELETE FROM receipt_match_rejections').run();
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(200);
    await vi.waitFor(() => expect(sqlite.prepare('SELECT split_kind AS k FROM receipt_matches WHERE receipt_id = ?').get(r)).not.toEqual({ k: null }));
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t)).toEqual({ status: 'open', a: userId('bulk') });
  });

  it('stops treating the Review item as the split\'s once a household member resolves it directly', async () => {
    const { r, t } = await guessedCharge();
    expect((await call('editor', 'POST', '/api/reviews/resolve', { transactionId: t })).status).toBe(200);
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
  });

  it.each([
    ['a whole-charge category pick', (t: number) => call('editor', 'PUT', `/api/transactions/${t}`, { categoryId: supplies })],
    ['a leg category pick', async (t: number) => call('editor', 'PATCH', `/api/transactions/${t}/splits/${legs(t)[0].id}`, { categoryId: groceries })],
    ['a bulk category change', (t: number) => call('bulk', 'POST', '/api/transactions/bulk-update', { ids: [t], updates: { categoryId: supplies } })],
  ])('leaves the Review item open after %s resolves it and the receipt\'s split replaces that pick, then Undo', async (_name, pick) => {
    const { r, t } = await guessedCharge();
    expect((await pick(t)).status).toBeLessThan(300);
    expect(reviewOf(t).status).toBe('resolved');
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
  });

  it('leaves the Review item open after a rule applied to existing charges resolves a one-category receipt\'s item and the receipt\'s category replaces that pick, then Undo', async () => {
    const r = receipt([{ d: 'CEREAL', amount: 10, category: groceries }, { d: 'MILK', amount: 10, category: groceries }]);
    const t = charge(22, supplies);
    sqlite.prepare('UPDATE transactions SET categorize_confidence = 0.6 WHERE id = ?').run(t);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await vi.waitFor(() => expect(sqlite.prepare('SELECT split_kind AS k FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ k: 'category' }));
    expect(reviewOf(t).status).toBe('open');
    expect((await call('bulk', 'POST', '/api/category-rules', { matchType: 'contains', pattern: 'SAMPLE MART', categoryId: supplies, applyToExisting: true })).status).toBe(201);
    expect(reviewOf(t).status).toBe('resolved');
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
  });

  it('leaves the Review item open after a split-list edit of the charge resolves it and the receipt\'s split replaces that edit, then Undo', async () => {
    const { r, t } = await guessedCharge();
    const parts = legs(t);
    expect((await call('editor', 'PUT', `/api/transactions/${t}`, { splits: parts.map((p, k) => ({ id: p.id, categoryId: k === 0 ? groceries : p.c, amount: p.a, note: p.note })) })).status).toBe(200);
    expect(reviewOf(t).status).toBe('resolved');
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
    expect((await call('editor', 'DELETE', `/api/receipts/${r}/split`)).status).toBe(200);
    expect(reviewOf(t).status).toBe('open');
  });

  it('takes a split back and shows it under Needs you with automatic splitting off when a correction makes the bill unsupported', async () => {
    expect((await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: false })).status).toBe(200);
    try {
      const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }, { d: 'SERVICE FEE', amount: 3 }]);
      const t = charge(28);
      expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { subtotal: 23, tax: 2, total: 25, tip: 3 })).status).toBe(200);
      expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(200);
      expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
      expect(legs(t).map((p) => [p.c, p.a])).toEqual([[supplies, 7], [groceries, 21]]);
      // The correction drops the fee: the $25 total now holds the tip, so $28 counts it twice.
      const fixed = await call('editor', 'PATCH', `/api/receipts/${r}`, { subtotal: 20, items: [{ description: 'DEODORANT', amount: 5, categoryId: supplies }, { description: 'GROCERIES BAG', amount: 15, categoryId: groceries }] });
      expect(fixed.status).toBe(200);
      expect(legs(t)).toEqual([]);
      const detail = (await call('editor', 'GET', `/api/receipts/${r}`)).body.data;
      expect(detail).toMatchObject({ stage: 'needs', reason: 'split_differs' });
    } finally {
      await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: true });
    }
  });

  it('keeps where a fee was printed when the item list is sent again without that detail, so a missing item never becomes tax', async () => {
    const sameLines = (cat: boolean) => [
      { description: 'DEODORANT', amount: 5, categoryId: cat ? supplies : null }, { description: 'GROCERIES BAG', amount: 15, categoryId: cat ? groceries : null },
      { description: 'SERVICE FEE', amount: 4 },
    ];
    const fee = (r: number, subtotal: number) => {
      sqlite.prepare("UPDATE receipts SET total = 30, subtotal = ?, tax = NULL WHERE id = ?").run(subtotal, r);
      sqlite.prepare("UPDATE receipt_items SET after_subtotal = 1 WHERE receipt_id = ? AND description = 'SERVICE FEE'").run(r);
    };
    const lines = [{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }, { d: 'SERVICE FEE', amount: 4 }];
    const mark = (r: number) => (sqlite.prepare("SELECT after_subtotal AS late FROM receipt_items WHERE receipt_id = ? AND description = 'SERVICE FEE'").get(r) as { late: number }).late;
    // A $4 item the reader missed under a $24 subtotal: rewriting the same lines must not let the $4 fee stand for it.
    const short = receipt(lines);
    fee(short, 24);
    const t1 = charge(30);
    await call('editor', 'POST', `/api/receipts/${short}/match`, { transactionId: t1 });
    expect((await call('editor', 'PATCH', `/api/receipts/${short}`, { items: sameLines(true) })).status).toBe(200);
    expect(mark(short)).toBe(1);
    await call('editor', 'POST', `/api/receipts/${short}/split`, {});
    await vi.waitFor(async () => expect((await call('editor', 'GET', `/api/receipts/${short}`)).body.data).toMatchObject({ stage: 'needs', reason: 'split_differs' }));
    expect(legs(t1)).toEqual([]);
    // A complete bill already split keeps the same legs when its list is rewritten.
    const whole = receipt(lines);
    fee(whole, 20);
    const t2 = charge(30);
    await call('editor', 'POST', `/api/receipts/${whole}/match`, { transactionId: t2 });
    await vi.waitFor(() => expect(legs(t2)).toHaveLength(2));
    const before = legs(t2);
    expect(before.map((l) => [l.c, l.a])).toEqual([[supplies, 7.5], [groceries, 22.5]]);
    expect((await call('editor', 'PATCH', `/api/receipts/${whole}`, { items: sameLines(true) })).status).toBe(200);
    expect(mark(whole)).toBe(1);
    expect(legs(t2)).toEqual(before);
    // Saying where the fee sits is a correction: the list may move it.
    expect((await call('editor', 'PATCH', `/api/receipts/${whole}`, { items: sameLines(true).map((i) => ({ ...i, afterSubtotal: false })) })).status).toBe(200);
    expect(mark(whole)).toBe(0);
  });

  it('keeps a fee below the subtotal when its amount is corrected by row, and gives two equal fees one mark each', async () => {
    const lines = [{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }, { d: 'SERVICE FEE', amount: 4 }];
    const marks = (r: number) => (sqlite.prepare("SELECT after_subtotal AS late FROM receipt_items WHERE receipt_id = ? AND description = 'SERVICE FEE' ORDER BY position").all(r) as { late: number }[]).map((m) => m.late);
    const rowsOf = (r: number) => (sqlite.prepare('SELECT id, description, amount FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(r) as { id: number; description: string; amount: number }[]);
    // $5 of merchandise is missing under a $25 subtotal; the fee below it was read as $4 and is corrected to $5, which must not let it stand for the missing item.
    const r = receipt(lines);
    sqlite.prepare("UPDATE receipts SET total = 30, subtotal = 25, tax = NULL WHERE id = ?").run(r);
    sqlite.prepare("UPDATE receipt_items SET after_subtotal = 1 WHERE receipt_id = ? AND description = 'SERVICE FEE'").run(r);
    const t = charge(30);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    const [a, b, fee] = rowsOf(r);
    const payload = [{ id: a.id, description: a.description, amount: 5, categoryId: supplies }, { id: b.id, description: b.description, amount: 15, categoryId: groceries }, { id: fee.id, description: 'SERVICE FEE', amount: 5 }];
    expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { items: payload })).status).toBe(200);
    expect(marks(r)).toEqual([1]);
    await call('editor', 'POST', `/api/receipts/${r}/split`, {});
    await vi.waitFor(async () => expect((await call('editor', 'GET', `/api/receipts/${r}`)).body.data).toMatchObject({ stage: 'needs', reason: 'split_differs' }));
    expect(legs(t)).toEqual([]);
    // The same edit sent with ids from before the lines were saved again (a reread gives every line a new id) is refused and changes nothing, so the fee cannot slip above the subtotal.
    const before = rowsOf(r);
    const stale = await call('editor', 'PATCH', `/api/receipts/${r}`, { items: payload.map((p) => ({ ...p, amount: p.description === 'SERVICE FEE' ? 4 : p.amount })) });
    expect(stale.status).toBe(409);
    expect(rowsOf(r)).toEqual(before);
    expect(marks(r)).toEqual([1]);
    expect(legs(t)).toEqual([]);
    const current = rowsOf(r);
    const twice = await call('editor', 'PATCH', `/api/receipts/${r}`, { items: [{ id: current[0].id, description: 'DEODORANT', amount: 5 }, { id: current[0].id, description: 'GROCERIES BAG', amount: 15 }, { id: current[2].id, description: 'SERVICE FEE', amount: 5 }] });
    expect(twice.status).toBe(409);
    expect(rowsOf(r)).toEqual(current);
    // Two $4 fees, one printed above the subtotal and one below it, keep their own marks whether the edit states one, both or neither.
    const two = receipt([...lines, { d: 'SERVICE FEE', amount: 4 }]);
    sqlite.prepare("UPDATE receipt_items SET after_subtotal = 1 WHERE id = (SELECT MAX(id) FROM receipt_items WHERE receipt_id = ?)").run(two);
    expect(marks(two)).toEqual([0, 1]);
    const fees = [{ description: 'SERVICE FEE', amount: 4 }, { description: 'SERVICE FEE', amount: 4 }];
    const send = async (second: boolean | undefined) => (await call('editor', 'PATCH', `/api/receipts/${two}`, { items: [{ description: 'DEODORANT', amount: 5 }, { description: 'GROCERIES BAG', amount: 15 }, fees[0], { ...fees[1], ...(second === undefined ? {} : { afterSubtotal: second }) }] })).status;
    expect(await send(undefined)).toBe(200);
    expect(marks(two)).toEqual([0, 1]);
    expect(await send(true)).toBe(200);
    expect(marks(two)).toEqual([0, 1]);
    expect(await send(false)).toBe(200);
    expect(marks(two)).toEqual([0, 0]);
  });

  it('takes a split back when a correction clears every item with automatic splitting off, keeping a person\'s earlier category and hand edits apart', async () => {
    expect((await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: false })).status).toBe(200);
    try {
      const lines = [{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }];
      const clear = async (r: number) => { expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { items: [] })).status).toBe(200); };
      // No earlier allocation: the legs go and the receipt is under Needs you.
      const a = receipt(lines);
      const t1 = charge();
      await call('editor', 'POST', `/api/receipts/${a}/match`, { transactionId: t1 });
      expect((await call('editor', 'POST', `/api/receipts/${a}/split`, {})).status).toBe(200);
      expect(legs(t1)).toHaveLength(2);
      await clear(a);
      expect(legs(t1)).toEqual([]);
      expect((await call('editor', 'GET', `/api/receipts/${a}`)).body.data).toMatchObject({ stage: 'needs', reason: 'split_differs' });
      // A person's earlier category comes back.
      const b = receipt(lines);
      const t2 = charge(22, groceries);
      await call('editor', 'POST', `/api/receipts/${b}/match`, { transactionId: t2 });
      expect((await call('editor', 'POST', `/api/receipts/${b}/split`, { replace: true })).status).toBe(200);
      await clear(b);
      expect(legs(t2)).toEqual([]);
      expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t2)).toEqual({ c: groceries });
      expect((await call('editor', 'GET', `/api/receipts/${b}`)).body.data).toMatchObject({ stage: 'needs', reason: 'split_differs' });
      // A hand edit of the split is the person's: clearing the items leaves it.
      const c = receipt(lines);
      const t3 = charge();
      await call('editor', 'POST', `/api/receipts/${c}/match`, { transactionId: t3 });
      expect((await call('editor', 'POST', `/api/receipts/${c}/split`, {})).status).toBe(200);
      expect((await call('editor', 'PATCH', `/api/transactions/${t3}/splits/${legs(t3)[0].id}`, { categoryId: groceries })).status).toBe(200);
      const edited = legs(t3).map((l) => ({ id: l.id, c: l.c, a: l.a, note: l.note }));
      expect(edited[0].c).toBe(groceries);
      await clear(c);
      expect(legs(t3)).toEqual(edited);
      // A matched receipt that never had a split, cleared, is not held for one.
      const d = receipt(lines);
      const t4 = charge();
      await call('editor', 'POST', `/api/receipts/${d}/match`, { transactionId: t4 });
      await clear(d);
      expect((await call('editor', 'GET', `/api/receipts/${d}`)).body.data.stage).toBe('matched');
    } finally {
      await call('editor', 'PUT', '/api/receipts/settings', { splitAuto: true });
    }
  });
});

// Intent (LEDG-41 plan): a charge that differs from the receipt total with no tip or tender line goes to Needs you; the switch and a person's own allocation only decide whether Ledger writes.
describe('a charge the receipt does not explain', () => {
  const inbox = async (r: number) => {
    const list = (await call('editor', 'GET', '/api/receipts')).body as unknown as { data: { id: number; stage: string; reason: string | null }[] };
    const row = list.data.find((x) => x.id === r)!;
    const detail = (await call('editor', 'GET', `/api/receipts/${r}`)).body.data;
    return { list: [row.stage, row.reason], detail: [detail.stage, detail.reason] };
  };
  it.each([
    ['switch on, nothing on the charge', '1', null],
    ['switch off, nothing on the charge', '0', null],
    ['switch on, a person\'s category on the charge', '1', 'category'],
    ['switch off, a person\'s category on the charge', '0', 'category'],
  ])('lists a 22.00 receipt matched to a 31.00 charge under Needs you, in the list and the detail, with %s, and writes nothing', async (_name, auto, earlier) => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(auto);
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge(31, earlier ? groceries : null);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await inbox(r)).toEqual({ list: ['needs', 'split_differs'], detail: ['needs', 'split_differs'] });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(409);
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(409);
    expect(legs(t)).toEqual([]);
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: earlier ? groceries : null });
  });
  // The balanced bill of receipt-splits.test.ts: 5.00 + 15.00 + a 1.00 fee = 21.00, 2.00 tax, and a 26.00 total that already holds the 3.00 tip.
  const tipBill = () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }, { d: 'SERVICE FEE', amount: 1 }]);
    sqlite.prepare('UPDATE receipts SET subtotal = 21, total = 26, tip = 3, card_charge = 26 WHERE id = ?').run(r);
    return r;
  };
  it.each([
    ['switch off, nothing on the charge', '0', null],
    ['switch off, a person\'s category on the charge', '0', 'category'],
    ['switch on, a person\'s category on the charge', '1', 'category'],
  ])('lists a 26.00 bill holding its 3.00 tip matched to a 29.00 charge under Needs you with %s, and writes nothing', async (_name, auto, earlier) => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(auto);
    const r = tipBill();
    expect(sqlite.prepare("SELECT subtotal, total, tip, card_charge AS card FROM receipts WHERE id = ?").get(r)).toEqual({ subtotal: 21, total: 26, tip: 3, card: 26 });
    expect(sqlite.prepare("SELECT amount FROM receipt_items WHERE receipt_id = ? AND description = 'SERVICE FEE'").get(r)).toEqual({ amount: 1 });
    const t = charge(29, earlier ? groceries : null);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await inbox(r)).toEqual({ list: ['needs', 'split_differs'], detail: ['needs', 'split_differs'] });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, { replace: true })).status).toBe(409);
    expect(legs(t)).toEqual([]);
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: earlier ? groceries : null });
  });
  it('keeps the same 26.00 bill matched to a 26.00 charge that already has a household category in Matched and handled, with the switch off', async () => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
    const r = tipBill();
    const t = charge(26, groceries);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(await inbox(r)).toEqual({ list: ['matched', null], detail: ['matched', null] });
    expect((await call('editor', 'GET', `/api/receipts/${r}`)).body.data.split.state).toBe('handled');
  });
  // The bill balances (tender agrees, items plus tax equal the charge) but taxed-only sharing of the tax and coupon gives the 5.00 item a negative part.
  it('keeps a balanced bill whose approved tax and coupon shares leave a negative part under Needs you with the switch on, writing nothing', async () => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }, { d: 'ORDER COUPON', amount: -6 }]);
    sqlite.prepare('UPDATE receipts SET subtotal = 14, total = 14.5, tax = 0.5, card_charge = 14.5 WHERE id = ?').run(r);
    sqlite.prepare("UPDATE receipt_items SET taxed = CASE description WHEN 'DEODORANT' THEN 1 WHEN 'GROCERIES BAG' THEN 0 ELSE NULL END WHERE receipt_id = ?").run(r);
    const t = charge(14.5);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await call('editor', 'GET', `/api/receipts/${r}`)).body.data.split.state).toBe('unreconciled');
    expect(await inbox(r)).toEqual({ list: ['needs', 'split_differs'], detail: ['needs', 'split_differs'] });
    expect(legs(t)).toEqual([]);
  });
  it('keeps a receipt that states no amount and has no items in Matched when a person attaches it', async () => {
    const blank = Number(sqlite.prepare("INSERT INTO receipts (state, read_status, store_name, purchase_date, tender) VALUES ('open', 'read', 'Sample Mart', '2026-12-18', 'card')").run().lastInsertRowid);
    const t = charge(22);
    await call('editor', 'POST', `/api/receipts/${blank}/match`, { transactionId: t });
    expect(await inbox(blank)).toEqual({ list: ['matched', null], detail: ['matched', null] });
    expect(legs(t)).toEqual([]);
  });
  it('takes back a split made by hand when both paid amounts are cleared but the items stay, and lists the receipt under Needs you, with the switch off', async () => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge(22);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect((await call('editor', 'POST', `/api/receipts/${r}/split`, {})).status).toBe(200);
    expect(legs(t)).toHaveLength(2);
    expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { total: null, cardCharge: null })).status).toBe(200);
    await vi.waitFor(() => expect(legs(t)).toEqual([]));
    expect(sqlite.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: null });
    expect(await inbox(r)).toEqual({ list: ['needs', 'split_differs'], detail: ['needs', 'split_differs'] });
  });
  it('lists a receipt whose tender is wrong under Needs you after its items are cleared, and not one that only lost its items', async () => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
    const wrong = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }]);
    const t1 = charge(31);
    await call('editor', 'POST', `/api/receipts/${wrong}/match`, { transactionId: t1 });
    sqlite.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(wrong);
    expect((await call('editor', 'GET', `/api/receipts/${wrong}`)).body.data.split.state).toBe('no_items');
    expect(await inbox(wrong)).toEqual({ list: ['needs', 'split_differs'], detail: ['needs', 'split_differs'] });
    const bare = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }]);
    const t2 = charge(22);
    await call('editor', 'POST', `/api/receipts/${bare}/match`, { transactionId: t2 });
    sqlite.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(bare);
    expect(await inbox(bare)).toEqual({ list: ['matched', null], detail: ['matched', null] });
  });
  it('keeps a receipt whose charge it explains in Matched when a person\'s own category is on the charge and the switch is off', async () => {
    sqlite.prepare("INSERT INTO app_config (key, value) VALUES ('receipts.split_auto', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge(22, groceries);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(await inbox(r)).toEqual({ list: ['matched', null], detail: ['matched', null] });
  });
});
