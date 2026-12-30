import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Three refund blockers found in the risk review of the refund update, each reproduced with synthetic rows:
// dismissing a refund question must not approve an unreviewed category, must not decline purchases the person
// never saw, and moving a category into Transfers must leave no pair or question that can no longer be answered.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-refund-repairs-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');

let sqlite: Database.Database;
let server: Server;
let base = '';
let visa = 0;
const cat: Record<string, number> = {};
let transferGroup = 0;

const api = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

function txn(date: string, text: string, amount: number, categoryName: string | null, confidence: number | null = null): number {
  return Number(sqlite.prepare('INSERT INTO transactions (account_id, date, description, bank_description, category_id, merchant_id, amount, categorize_confidence, needs_review) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(visa, date, text, text, categoryName ? cat[categoryName] : null, merchants.resolveMerchantId(text, sqlite), amount, confidence, confidence != null && confidence < 0.8 ? 1 : 0).lastInsertRowid);
}
let merchants: typeof import('../src/db/merchants.js');

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  (await import('../src/db/migrate.js')).runMigrations(sqlite);
  merchants = await import('../src/db/merchants.js');
  const owner = Number(sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('o', 'x', 'Owner', 'owner')").run().lastInsertRowid);
  visa = Number(sqlite.prepare("INSERT INTO accounts (name, type, classification, owner, last_four) VALUES ('Visa', 'credit', 'liability', 'owner', '2222')").run().lastInsertRowid);
  sqlite.prepare('INSERT INTO account_owners (account_id, user_id) VALUES (?, ?)').run(visa, owner);
  for (const n of ['Furnishings', 'Appliances', 'Electronics']) {
    cat[n] = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Repairs', ?, ?, 'expense')").run(n, `Repairs: ${n}`).lastInsertRowid);
  }
  transferGroup = Number(sqlite.prepare("INSERT INTO category_groups (type, name, sort_order) VALUES ('transfer', 'Moves', 99)").run().lastInsertRowid);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId: owner, username: 'o', displayName: 'o', role: 'owner' };
    next();
  });
  app.use('/refunds', (await import('../src/routes/refunds.js')).default);
  app.use('/categories', (await import('../src/routes/categories.js')).default);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const openReview = (id: number) => sqlite.prepare("SELECT reason FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(id) as { reason: string } | undefined;
const needsReview = (id: number) => (sqlite.prepare('SELECT needs_review n FROM transactions WHERE id = ?').get(id) as { n: number }).n;

describe('None of these on a credit whose category was never confirmed', () => {
  it('leaves the low-confidence category review open', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    for (const d of ['2026-01-03', '2026-01-04', '2026-01-05']) txn(d, 'WAYFAIR HOME', 25, 'Furnishings');
    const credit = txn('2026-01-10', 'WAYFAIR HOME', -25, 'Furnishings', 0.25);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason) VALUES (?, 'open', 'auto_low_confidence')").run(credit);
    pairNewCredits(sqlite, [credit]);
    expect(openReview(credit)?.reason).toBe('possible_refund');

    expect((await api('POST', `/refunds/${credit}/dismiss`)).status).toBe(200);

    expect(openReview(credit)?.reason).toBe('auto_low_confidence');
    expect(needsReview(credit)).toBe(1);
  });
});

describe('None of these only declines the purchases shown', () => {
  it('keeps the fourth same-seller purchase available to the manual picker, and pairable', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const first = txn('2026-02-01', 'COSTCO WHSE', 25, 'Appliances');
    for (const d of ['2026-02-02', '2026-02-03', '2026-02-04']) txn(d, 'COSTCO WHSE', 25, 'Appliances');
    const credit = txn('2026-02-10', 'COSTCO WHSE', -25, null);
    pairNewCredits(sqlite, [credit]);
    expect((await api('GET', `/refunds/${credit}`)).body.data.candidates).toHaveLength(3);

    await api('POST', `/refunds/${credit}/dismiss`);

    const picker = (await api('GET', `/refunds/${credit}/purchases?q=costco`)).body.data as { id: number }[];
    expect(picker.map((p) => p.id)).toEqual([first]);
    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: first })).status).toBe(201);
  });
});

describe('moving a category into Transfers', () => {
  it('unlinks its pairs, restores the earlier category and closes questions that can no longer be answered', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const purchase = txn('2026-03-02', 'BEST BUY 00012', 40, 'Appliances');
    const paired = txn('2026-03-09', 'BEST BUY 00012', -40, null);
    pairNewCredits(sqlite, [paired]);
    expect((await api('GET', `/refunds/${paired}`)).body.data.state).toBe('paired');
    expect((sqlite.prepare('SELECT category_id c FROM transactions WHERE id = ?').get(paired) as { c: number }).c).toBe(cat.Appliances);

    for (const d of ['2026-03-03', '2026-03-04']) txn(d, 'LOWES 1234', 18, 'Electronics');
    const asked = txn('2026-03-12', 'LOWES 1234', -18, 'Appliances');
    pairNewCredits(sqlite, [asked]);
    expect(openReview(asked)?.reason).toBe('possible_refund');

    const moved = await api('PUT', `/categories/${cat.Appliances}`, { groupId: transferGroup });
    expect(moved.status).toBe(200);

    expect((await api('GET', `/refunds/${purchase}`)).body.data.role).toBe('none');
    expect((await api('GET', `/refunds/${paired}`)).body.data.role).toBe('credit');
    expect((sqlite.prepare('SELECT category_id c FROM transactions WHERE id = ?').get(paired) as { c: number | null }).c).toBeNull();
    expect(openReview(paired)?.reason).toBe('auto_uncategorized');
    expect(openReview(asked)).toBeUndefined();
  });
});
