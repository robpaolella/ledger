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
let incomeGroup = 0;

const api = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

// What the drawer does: answer None of these about the suggestions it displayed.
const dismiss = async (creditId: number) => {
  const panel = (await api('GET', `/refunds/${creditId}`)).body.data;
  return api('POST', `/refunds/${creditId}/dismiss`, { candidateIds: (panel?.candidates ?? []).map((c: { id: number }) => c.id) });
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
  for (const n of ['Furnishings', 'Appliances', 'Electronics', 'Garden', 'Tools', 'Pets', 'Books', 'Hardware']) {
    cat[n] = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Repairs', ?, ?, 'expense')").run(n, `Repairs: ${n}`).lastInsertRowid);
  }
  transferGroup = Number(sqlite.prepare("INSERT INTO category_groups (type, name, sort_order) VALUES ('transfer', 'Moves', 99)").run().lastInsertRowid);

  incomeGroup = Number(sqlite.prepare("INSERT INTO category_groups (type, name, sort_order) VALUES ('income', 'Receipts', 98)").run().lastInsertRowid);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId: owner, username: 'o', displayName: 'o', role: 'owner' };
    next();
  });
  app.use('/refunds', (await import('../src/routes/refunds.js')).default);
  app.use('/transactions', (await import('../src/routes/transactions.js')).default);
  app.use('/category-rules', (await import('../src/routes/categoryRules.js')).default);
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

    expect((await dismiss(credit)).status).toBe(200);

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

    await dismiss(credit);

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

const rowOf = (id: number) => sqlite.prepare('SELECT category_id c, categorize_confidence conf, needs_review n FROM transactions WHERE id = ?').get(id) as { c: number | null; conf: number | null; n: number };

describe('category review across Pair and Unlink', () => {
  it('gives back the review an unconfirmed category still owed, with its confidence', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const a = txn('2026-04-01', 'GARDEN SUPPLY', 28, 'Garden');
    txn('2026-04-02', 'GARDEN SUPPLY', 28, 'Garden');
    const credit = txn('2026-04-10', 'GARDEN SUPPLY', -28, 'Furnishings', 0.25);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason) VALUES (?, 'open', 'auto_low_confidence')").run(credit);
    pairNewCredits(sqlite, [credit]);

    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: a })).status).toBe(201);
    expect(rowOf(credit)).toMatchObject({ c: cat.Garden, n: 0 });
    expect(openReview(credit)).toBeUndefined();

    expect((await api('DELETE', `/refunds/${credit}`)).status).toBe(200);
    expect(rowOf(credit)).toMatchObject({ c: cat.Furnishings, conf: 0.25, n: 1 });
    expect(openReview(credit)?.reason).toBe('auto_low_confidence');
  });

  it('does not reopen a category the person marked reviewed, on Pair or Unlink', async () => {
    const a = txn('2026-05-01', 'TOOL SHED', 21, 'Tools');
    const credit = txn('2026-05-10', 'TOOL SHED', -21, 'Tools', 0.3);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason) VALUES (?, 'resolved', 'auto_low_confidence')").run(credit);
    sqlite.prepare('UPDATE transactions SET needs_review = 0 WHERE id = ?').run(credit);

    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: a })).status).toBe(201);
    expect(openReview(credit)).toBeUndefined();
    expect(needsReview(credit)).toBe(0);

    await api('DELETE', `/refunds/${credit}`);
    expect(openReview(credit)).toBeUndefined();
    expect(rowOf(credit)).toMatchObject({ c: cat.Tools, conf: 0.3, n: 0 });
  });

  it('leaves a category the person refiled after pairing alone on Unlink', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const a = txn('2026-06-01', 'PET DEPOT', 33, 'Pets');
    txn('2026-06-02', 'PET DEPOT', 33, 'Pets');
    const credit = txn('2026-06-10', 'PET DEPOT', -33, 'Books', 0.2);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason) VALUES (?, 'open', 'auto_low_confidence')").run(credit);
    pairNewCredits(sqlite, [credit]);
    await api('POST', `/refunds/${credit}/pair`, { purchaseId: a });
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(cat.Electronics, credit);

    await api('DELETE', `/refunds/${credit}`);
    expect(rowOf(credit)).toMatchObject({ c: cat.Electronics, conf: null, n: 0 });
    expect(openReview(credit)).toBeUndefined();
  });
});

describe('None of these is bound to the suggestions displayed', () => {
  it('refuses a stale answer, records nothing, and keeps the newer purchase searchable', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    for (const d of ['2026-07-01', '2026-07-02', '2026-07-03']) txn(d, 'MAPLE FRAMES', 60, 'Furnishings');
    const credit = txn('2026-07-10', 'MAPLE FRAMES', -60, null);
    pairNewCredits(sqlite, [credit]);
    const shown = ((await api('GET', `/refunds/${credit}`)).body.data.candidates as { id: number }[]).map((c) => c.id);
    const nearer = txn('2026-07-09', 'MAPLE FRAMES', 60, 'Furnishings');

    const stale = await api('POST', `/refunds/${credit}/dismiss`, { candidateIds: shown });
    expect(stale.status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) n FROM refund_links WHERE refund_transaction_id = ?').get(credit)).toEqual({ n: 0 });
    expect(openReview(credit)?.reason).toBe('possible_refund');

    const fresh = (await api('GET', `/refunds/${credit}`)).body.data.candidates as { id: number }[];
    expect(fresh[0].id).toBe(nearer);
    expect((await api('POST', `/refunds/${credit}/dismiss`, { candidateIds: fresh.map((c) => c.id) })).status).toBe(200);
  });
});

describe('moving a category into Income', () => {
  it('unlinks a pair whose purchase became income, and still lets an income-coded credit be paired by hand', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const purchase = txn('2026-08-02', 'LUMBER YARD', 45, 'Hardware');
    const credit = txn('2026-08-09', 'LUMBER YARD', -45, null);
    pairNewCredits(sqlite, [credit]);
    expect(rowOf(credit).c).toBe(cat.Hardware);

    expect((await api('PUT', `/categories/${cat.Hardware}`, { groupId: incomeGroup })).status).toBe(200);

    expect((await api('GET', `/refunds/${purchase}`)).body.data.role).toBe('none');
    expect(rowOf(credit).c).toBeNull();
    expect(openReview(credit)?.reason).toBe('auto_uncategorized');

    const other = txn('2026-08-03', 'LUMBER YARD', 45, 'Tools');
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(cat.Hardware, credit);
    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: other })).status).toBe(201);
    expect((await api('GET', `/refunds/${credit}`)).body.data.state).toBe('paired');
  });
});

describe('refund_links on a database that ran the first version of the migration', () => {
  it('gains the two review columns once, keeping its rows', async () => {
    const Db = (await import('better-sqlite3')).default;
    const old = new Db(':memory:');
    old.exec(`CREATE TABLE transactions (id INTEGER PRIMARY KEY); CREATE TABLE categories (id INTEGER PRIMARY KEY);
      CREATE TABLE refund_links (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_transaction_id INTEGER, refund_transaction_id INTEGER NOT NULL,
        amount REAL NOT NULL, linked_by TEXT NOT NULL DEFAULT 'auto', status TEXT NOT NULL DEFAULT 'linked', category_before INTEGER, category_copied INTEGER,
        created_at TEXT, unlinked_at TEXT);
      INSERT INTO refund_links (purchase_transaction_id, refund_transaction_id, amount) VALUES (1, 2, 9.5);`);
    const { migrateRefundLinks } = await import('../src/db/migrate-refund-links.js');
    migrateRefundLinks(old);
    migrateRefundLinks(old);
    expect(old.prepare('SELECT amount, confidence_before c, review_before r FROM refund_links').all()).toEqual([{ amount: 9.5, c: null, r: null }]);
  });
});

describe('None of these from a stale second tab', () => {
  it('writes nothing once another tab paired or dismissed the credit, and the tab sees the new state', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    const a = txn('2026-09-01', 'KITE SHOP', 12, 'Books');
    txn('2026-09-02', 'KITE SHOP', 12, 'Books');
    const credit = txn('2026-09-10', 'KITE SHOP', -12, null);
    pairNewCredits(sqlite, [credit]);
    const tabA = ((await api('GET', `/refunds/${credit}`)).body.data.candidates as { id: number }[]).map((c) => c.id);

    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: a })).status).toBe(201);
    const before = sqlite.prepare('SELECT COUNT(*) n FROM refund_links').get();
    expect((await api('POST', `/refunds/${credit}/dismiss`, { candidateIds: tabA })).status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) n FROM refund_links').get()).toEqual(before);
    expect((await api('GET', `/refunds/${credit}`)).body.data.state).toBe('paired');

    txn('2026-09-11', 'KITE SHOP', 12, 'Books');
    const credit2 = txn('2026-09-12', 'KITE SHOP', -12, null);
    pairNewCredits(sqlite, [credit2]);
    const shown = ((await api('GET', `/refunds/${credit2}`)).body.data.candidates as { id: number }[]).map((c) => c.id);
    expect((await api('POST', `/refunds/${credit2}/dismiss`, { candidateIds: shown })).status).toBe(200);
    const after = sqlite.prepare('SELECT COUNT(*) n FROM refund_links').get();
    expect((await api('POST', `/refunds/${credit2}/dismiss`, { candidateIds: shown })).status).toBe(409);
    expect(sqlite.prepare('SELECT COUNT(*) n FROM refund_links').get()).toEqual(after);
  });
});

describe('a person refiling a paired credit', () => {
  it('ends restoration authority even if they pick the copied category again', async () => {
    const a = txn('2026-10-01', 'RUG BARN', 70, 'Garden');
    const credit = txn('2026-10-08', 'RUG BARN', -70, 'Books', 0.2);
    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: a })).status).toBe(201);
    expect(rowOf(credit).c).toBe(cat.Garden);
    const edit = (categoryId: number) => api('PUT', `/transactions/${credit}`, { categoryId });

    expect((await edit(cat.Pets)).status).toBe(200);
    expect((await edit(cat.Garden)).status).toBe(200);

    await api('DELETE', `/refunds/${credit}`);
    expect(rowOf(credit).c).toBe(cat.Garden);
  });
});

describe('Apply to existing on more rows than SQLite can bind at once', () => {
  it('ends restore authority for a paired credit in a later batch and leaves an unrelated pair alone', async () => {
    const other = txn('2026-11-01', 'OTHER SHOP', 15, 'Garden');
    const otherCredit = txn('2026-11-05', 'OTHER SHOP', -15, 'Books');
    expect((await api('POST', `/refunds/${otherCredit}/pair`, { purchaseId: other })).status).toBe(201);

    const ins = sqlite.prepare("INSERT INTO transactions (account_id, date, description, bank_description, amount) VALUES (?, '2026-11-10', ?, ?, 1)");
    sqlite.transaction(() => { for (let i = 0; i < 33000; i++) ins.run(visa, `BIGAPPLY ROW ${i}`, `BIGAPPLY ROW ${i}`); })();
    const a = txn('2026-11-02', 'BIGAPPLY SHOP', 30, 'Garden');
    const credit = txn('2026-11-06', 'BIGAPPLY SHOP', -30, 'Books');
    expect((await api('POST', `/refunds/${credit}/pair`, { purchaseId: a })).status).toBe(201);

    const made = await api('POST', '/category-rules', { matchType: 'contains', pattern: 'BIGAPPLY', categoryId: cat.Pets, applyToExisting: true });
    expect(made.status).toBe(201);
    expect(made.body.data.affected).toBe(33002);

    await api('DELETE', `/refunds/${credit}`);
    await api('DELETE', `/refunds/${otherCredit}`);
    expect(rowOf(credit).c).toBe(cat.Pets);
    expect(rowOf(otherCredit).c).toBe(cat.Books);
  });
});
