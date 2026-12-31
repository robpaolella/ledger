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
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { data: ApiData; error?: string } };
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
const legs = (t: number) => (sqlite.prepare('SELECT category_id AS c, amount AS a, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t) as { c: number; a: number; note: string | null }[]);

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
  for (const [name, role, perms] of [['editor', 'member', ['transactions.edit']], ['viewer', 'member', []]] as [string, string, string[]][]) {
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

    const next = receipt([{ d: 'Groceries Bag', amount: 22 }]);
    const t2 = charge();
    await call('editor', 'POST', `/api/receipts/${next}/match`, { transactionId: t2 });
    expect(sqlite.prepare('SELECT category_id AS c, categorize_source AS s FROM transactions WHERE id = ?').get(t2)).toEqual({ c: groceries, s: 'receipt' });
  });

  it('teaches the next receipt when a person corrects a part on the transaction', async () => {
    const r = receipt([{ d: 'DEODORANT', amount: 5, category: supplies }, { d: 'GROCERIES BAG', amount: 15, category: groceries }]);
    const t = charge();
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    const parts = legs(t);
    const edit = await call('editor', 'PUT', `/api/transactions/${t}`, { splits: [{ categoryId: groceries, amount: parts[0].a, note: parts[0].note }, { categoryId: groceries, amount: parts[1].a, note: parts[1].note }] });
    expect(edit.status).toBe(200);
    const next = receipt([{ d: 'DEODORANT', amount: 22 }]);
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
