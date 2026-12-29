import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Edge cases a code review found around refund pairing: Amazon orders, seller names, which three
// candidates show, the lifetime of the "Possible refund" question, pairs kept true by later edits,
// Unlink after the purchase was refiled, and budget alerts seeing final categories.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-refund-invariants-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');

let sqlite: Database.Database;
let svc: typeof import('../src/services/refundPairing.js');
let merchants: typeof import('../src/db/merchants.js');
let server: Server;
let base = '';
const acct: Record<string, number> = {};
const cat: Record<string, number> = {};
let owner = 0;

const category = (name: string): number => cat[name] ?? (cat[name] = Number(sqlite.prepare(
  "INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Inv', ?, ?, 'expense')",
).run(name, `Inv: ${name}`).lastInsertRowid));

function add(account: string, date: string, text: string, amount: number, categoryName: string | null): number {
  return Number(sqlite.prepare(`
    INSERT INTO transactions (account_id, date, description, bank_description, category_id, merchant_id, amount, needs_review)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(acct[account], date, text, text, categoryName ? category(categoryName) : null, merchants.resolveMerchantId(text, sqlite), amount).lastInsertRowid);
}
const catOf = (id: number) => (sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(id) as { category_id: number | null }).category_id;
const review = (id: number) => sqlite.prepare('SELECT status, reason FROM transaction_reviews WHERE transaction_id = ?').get(id) as { status: string; reason: string } | undefined;
const needsReview = (id: number) => (sqlite.prepare('SELECT needs_review AS n FROM transactions WHERE id = ?').get(id) as { n: number }).n;
const linkCount = (credit: number) => (sqlite.prepare("SELECT COUNT(*) AS n FROM refund_links WHERE status = 'linked' AND refund_transaction_id = ?").get(credit) as { n: number }).n;

const api = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  (await import('../src/db/migrate.js')).runMigrations(sqlite);
  merchants = await import('../src/db/merchants.js');
  svc = await import('../src/services/refundPairing.js');
  owner = Number(sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('o', 'x', 'Owner', 'owner')").run().lastInsertRowid);
  const mk = (name: string, type: string, cls: string, last: string) =>
    Number(sqlite.prepare('INSERT INTO accounts (name, type, classification, owner, last_four) VALUES (?, ?, ?, ?, ?)').run(name, type, cls, 'owner', last).lastInsertRowid);
  acct.visa = mk('Inv Visa', 'credit', 'liability', '2222');
  acct.mc = mk('Inv Mastercard', 'credit', 'liability', '5555');
  acct.chk = mk('Inv Checking', 'checking', 'liquid', '1111');
  sqlite.prepare('INSERT INTO account_owners (account_id, user_id) VALUES (?, ?)').run(acct.visa, owner);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { userId: owner, username: 'o', displayName: 'o', role: 'owner' }; next(); });
  app.use('/refunds', (await import('../src/routes/refunds.js')).default);
  app.use('/reviews', (await import('../src/routes/reviews.js')).default);
  app.use('/transactions', (await import('../src/routes/transactions.js')).default);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server?.close(); fs.rmSync(scratch, { recursive: true, force: true }); });

describe('seller names', () => {
  it('agree across wallet prefixes, store numbers and a leading "The"', () => {
    expect(svc.sellerNamesAgree('SQ *BLUE FERN NURSERY', 'BLUE FERN NURSERY RETURN')).toBe(true);
    expect(svc.sellerNamesAgree('HARBOR GRILL', 'TST* HARBOR GRILL SAN DIEGO')).toBe(true);
    expect(svc.sellerNamesAgree('HOME DEPOT', 'THE HOME DEPOT #4410')).toBe(true);
  });

  it('do not agree on a shared generic word, a single short token, or different sellers', () => {
    expect(svc.sellerNamesAgree('THE STORE', 'THE STORE')).toBe(false);
    expect(svc.sellerNamesAgree('GRILL', 'HARBOR GRILL')).toBe(true); // one real word, whole in the longer name
    expect(svc.sellerNamesAgree('SHOP ONLINE', 'ONLINE SHOP DEPOT')).toBe(false);
    expect(svc.sellerNamesAgree('TARGET', 'WALGREENS')).toBe(false);
  });

  it('strict mode (two different merchant records) accepts only equal names', () => {
    expect(svc.sellerNamesAgree('ACME TOOLS', 'ACME TOOLS OUTLET', true)).toBe(false);
    expect(svc.sellerNamesAgree('BLUE FERN NURSERY', 'SQ *BLUE FERN NURSERY RETURN', true)).toBe(true);
  });
});

describe('Amazon orders', () => {
  let a1 = 0; let a2 = 0; let amazonCredit = 0; let walgreens = 0; let otherCard = 0;
  beforeAll(() => {
    for (const n of ['113-0000001-0000001', '113-0000002-0000002']) {
      sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(n);
    }
    a1 = add('visa', '2026-10-08', 'AMZN Mktp US*AAA111', 40.0, 'Pets');
    a2 = add('visa', '2026-10-09', 'AMZN Mktp US*AAA222', 22.5, 'Pets');
    for (const id of [a1, a2]) sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, ?)').run(id, '113-0000001-0000001', 31.25);
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-10-20', -12.5, '113-0000001-0000001', 1)").run();
    amazonCredit = add('visa', '2026-10-20', 'AMZN Mktp US*RF0001', -12.5, null);
    walgreens = add('visa', '2026-10-20', 'WALGREENS #3321', -12.5, null);
    otherCard = add('mc', '2026-10-20', 'AMZN Mktp US*RF0002', -12.5, null);
  });

  it('a genuine Amazon credit whose order has two shipments is a question, not an automatic pair', () => {
    const v = svc.assessCredit(sqlite, amazonCredit)!;
    expect(v.tier).toBe('suggest');
    expect(v.candidates.map((c) => c.id).sort()).toEqual([a1, a2].sort());
  });

  it('a credit that is not from Amazon never takes an order number, even with the same amount and date', () => {
    expect(svc.assessCredit(sqlite, walgreens)!.tier).toBe('none');
  });

  it('an Amazon credit on another card than the order purchase is not paired by order', () => {
    expect(svc.assessCredit(sqlite, otherCard)!.tier).not.toBe('order');
  });
});

describe('the three candidates shown', () => {
  it('are the three nearest purchases, whatever their amounts', async () => {
    const sp = [
      add('visa', '2026-09-01', 'SPOTIFY USA', 9.99, 'Streaming'),     // exact, farthest
      add('visa', '2026-10-01', 'SPOTIFY USA', 30.0, 'Gifts'),        // larger, near
      add('visa', '2026-10-15', 'SPOTIFY USA', 25.0, 'Gifts'),         // larger, nearer
      add('visa', '2026-11-01', 'SPOTIFY USA', 19.99, 'Gifts'),        // larger, nearest
    ];
    const credit = add('visa', '2026-11-10', 'SPOTIFY USA', -9.99, null);
    expect(svc.pairNewCredits(sqlite, [credit])).toEqual({ paired: 0, asked: 1 });
    const panel = (await api('GET', `/refunds/${credit}`)).body.data;
    expect(panel.candidates.map((c: { id: number }) => c.id)).toEqual([sp[3], sp[2], sp[1]]);
    expect(panel.more).toBe(1);
  });
});

describe('the Possible refund question', () => {
  let credit = 0; let purchaseA = 0; let purchaseB = 0;
  beforeAll(() => {
    purchaseA = add('visa', '2026-10-05', 'HULU', 17.99, 'Streaming');
    purchaseB = add('visa', '2026-11-05', 'HULU', 17.99, 'Streaming');
    credit = add('visa', '2026-11-20', 'HULU', -17.99, null);
    svc.pairNewCredits(sqlite, [credit]);
  });

  it('survives a category change, a split edit, a bulk category change and a manual flag', async () => {
    expect(review(credit)).toEqual({ status: 'open', reason: 'possible_refund' });
    await api('PUT', `/transactions/${credit}`, { categoryId: cat.Streaming });
    await api('POST', '/transactions/bulk-update', { ids: [credit], updates: { categoryId: cat.Streaming } });
    await api('POST', '/reviews/flag', { transactionId: credit, note: 'look again' });
    expect(review(credit)).toEqual({ status: 'open', reason: 'possible_refund' });
    expect(needsReview(credit)).toBe(1);
  });

  it('is still answerable when its candidates have gone', async () => {
    const lone = add('visa', '2026-11-22', 'HULU', -17.99, 'Streaming');
    svc.pairNewCredits(sqlite, [lone]);
    sqlite.prepare('UPDATE transactions SET date = ? WHERE id IN (?, ?)').run('2025-01-01', purchaseA, purchaseB);
    const panel = (await api('GET', `/refunds/${lone}`)).body.data;
    expect(panel).toMatchObject({ state: 'question', candidates: [] });
    expect((await api('POST', `/refunds/${lone}/dismiss`)).status).toBe(200);
    expect(review(lone)?.status).toBe('resolved');
    sqlite.prepare('UPDATE transactions SET date = ? WHERE id = ?').run('2026-10-05', purchaseA);
    sqlite.prepare('UPDATE transactions SET date = ? WHERE id = ?').run('2026-11-05', purchaseB);
  });

  it('closes on Pair even while the credit has no category, and sends it back to Review as uncategorized', async () => {
    const bare = add('visa', '2026-11-25', 'HULU', -17.99, null);
    svc.pairNewCredits(sqlite, [bare]);
    sqlite.prepare('UPDATE transactions SET category_id = NULL WHERE id = ?').run(bare);
    sqlite.prepare('UPDATE transactions SET category_id = NULL WHERE id IN (?, ?)').run(purchaseA, purchaseB); // nothing to copy
    expect((await api('POST', `/refunds/${bare}/pair`, { purchaseId: purchaseB })).status).toBe(201);
    expect(review(bare)).toEqual({ status: 'open', reason: 'auto_uncategorized' });
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id IN (?, ?)').run(cat.Streaming, purchaseA, purchaseB);
  });

  it('pairing does not close an unrelated manual review', () => {
    const c = add('visa', '2026-11-26', 'HULU', -17.99, 'Streaming');
    svc.pairNewCredits(sqlite, [c]);
    sqlite.prepare("UPDATE transaction_reviews SET status = 'resolved' WHERE transaction_id = ?").run(c);
    const manual = add('visa', '2026-11-27', 'HULU', -5, 'Streaming');
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason) VALUES (?, 'open', 'manual')").run(manual);
    sqlite.prepare('UPDATE transactions SET needs_review = 1 WHERE id = ?').run(manual);
    const fresh = add('visa', '2026-11-01', 'HULU PLUS', 30, 'Streaming');
    expect(svc.linkRefund(sqlite, { creditId: manual, purchaseId: fresh, by: 'manual' }).ok).toBe(true);
    expect(review(manual)).toEqual({ status: 'open', reason: 'manual' });
  });
});

describe('pairs kept true by later edits', () => {
  it('a purchase edited below what its refunds cover unlinks the newest refund and restores its category', async () => {
    const p = add('visa', '2026-09-01', 'IKEA', 100, 'Furnishings');
    const c1 = add('visa', '2026-09-05', 'IKEA', -50, 'Misc');
    const c2 = add('visa', '2026-09-06', 'IKEA', -30, 'Misc');
    svc.linkRefund(sqlite, { creditId: c1, purchaseId: p, by: 'manual' });
    svc.linkRefund(sqlite, { creditId: c2, purchaseId: p, by: 'manual' });
    expect(catOf(c2)).toBe(cat.Furnishings);
    await api('PUT', `/transactions/${p}`, { amount: 60 });
    expect([linkCount(c1), linkCount(c2)]).toEqual([1, 0]);
    expect(catOf(c2)).toBe(cat.Misc);
  });

  it('an edited credit amount is restated on the pair', async () => {
    const p = add('visa', '2026-09-01', 'WAYFAIR', 100, 'Furnishings');
    const c = add('visa', '2026-09-05', 'WAYFAIR', -40, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    await api('PUT', `/transactions/${c}`, { amount: -25 });
    expect(sqlite.prepare("SELECT amount FROM refund_links WHERE refund_transaction_id = ? AND status = 'linked'").get(c)).toEqual({ amount: 25 });
  });

  it('moving the purchase after its refund breaks the pair', async () => {
    const p = add('visa', '2026-09-01', 'LOWES', 80, 'Furnishings');
    const c = add('visa', '2026-09-05', 'LOWES', -80, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    await api('POST', '/transactions/bulk-update', { ids: [p], updates: { date: '2026-09-20' } });
    expect(linkCount(c)).toBe(0);
    expect(catOf(c)).toBe(cat.Misc);
  });

  it('a transfer link on either row breaks the pair, and a transfer purchase cannot be paired by hand', async () => {
    const p = add('chk', '2026-09-01', 'ACME', 90, 'Furnishings');
    const c = add('chk', '2026-09-05', 'ACME', -90, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    const other = add('visa', '2026-09-05', 'ACME XFER', 90, null);
    expect((await api('POST', `/transactions/${c}/transfer-link`, { otherId: other })).status).toBe(201);
    expect(linkCount(c)).toBe(0);
    const transferCat = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Inv', 'Move money', 'Inv: Move money', 'transfer')").run().lastInsertRowid);
    const xfer = add('visa', '2026-09-01', 'TRANSFER OUT', 10, null);
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(transferCat, xfer);
    const lone = add('visa', '2026-09-02', 'TRANSFER LOOKALIKE', -10, 'Misc');
    expect(svc.linkRefund(sqlite, { creditId: lone, purchaseId: xfer, by: 'manual' })).toEqual({ ok: false, error: 'not-a-purchase' });
  });

  it('deleting the purchase gives its surviving credit the earlier category back', async () => {
    const p = add('visa', '2026-09-01', 'CRATE', 60, 'Furnishings');
    const c = add('visa', '2026-09-05', 'CRATE', -60, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    await api('POST', '/transactions/bulk-delete', { ids: [p] });
    expect(catOf(c)).toBe(cat.Misc);
    const p2 = add('visa', '2026-09-01', 'CRATE', 60, 'Furnishings');
    const c2 = add('visa', '2026-09-05', 'CRATE', -60, 'Misc');
    svc.linkRefund(sqlite, { creditId: c2, purchaseId: p2, by: 'manual' });
    await api('DELETE', `/transactions/${p2}`);
    expect(catOf(c2)).toBe(cat.Misc);
  });
});

describe('Unlink restores what pairing replaced', () => {
  it('restores the credit category even after the purchase was refiled', async () => {
    const p = add('visa', '2026-09-01', 'MENARDS', 70, 'Furnishings');
    const c = add('visa', '2026-09-05', 'MENARDS', -70, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(category('Garden'), p);
    const out = (await api('DELETE', `/refunds/${c}`)).body.data;
    expect(out).toMatchObject({ restored: true, categoryId: cat.Misc });
    expect(catOf(c)).toBe(cat.Misc);
  });

  it('leaves a category the person chose after pairing', async () => {
    const p = add('visa', '2026-09-01', 'HARDWARE', 70, 'Furnishings');
    const c = add('visa', '2026-09-05', 'HARDWARE', -70, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(category('Garden'), c);
    expect((await api('DELETE', `/refunds/${c}`)).body.data).toMatchObject({ restored: false, categoryId: cat.Garden });
  });

  it('shows the category pairing actually copied, not the purchase\'s current one', async () => {
    const p = add('visa', '2026-09-01', 'SUPPLY CO', 70, 'Furnishings');
    const c = add('visa', '2026-09-05', 'SUPPLY CO', -70, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(category('Garden'), p);
    expect((await api('GET', `/refunds/${c}`)).body.data.categoryCopied).toMatchObject({ subName: 'Furnishings' });
  });
});

describe('a credit that was misfiled as income', () => {
  it('can still be paired by hand', async () => {
    sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Inv', 'Paycheck', 'Inv: Paycheck', 'income')").run();
    const incomeCat = (sqlite.prepare("SELECT id FROM categories WHERE sub_name = 'Paycheck'").get() as { id: number }).id;
    const p = add('visa', '2026-09-01', 'BOOKSHOP', 40, 'Furnishings');
    const c = add('visa', '2026-09-05', 'BOOKSHOP', -40, null);
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(incomeCat, c);
    expect((await api('GET', `/refunds/${c}`)).body.data).toMatchObject({ role: 'credit', state: 'unpaired' });
    expect((await api('POST', `/refunds/${c}/pair`, { purchaseId: p })).status).toBe(201);
  });
});

describe('budget alerts see final categories', () => {
  it('a purchase and its refund in one import do not raise an over-budget alert', async () => {
    const { commitImport } = await import('../src/services/importCommit.js');
    const goods = category('Goods');
    const other = category('OtherSpend');
    sqlite.prepare('INSERT INTO budgets (category_id, month, amount, override) VALUES (?, ?, 100, 0)').run(goods, '2027-02');
    const res = commitImport(sqlite, { accountId: acct.visa, transactions: [
      { date: '2027-02-03', description: 'GADGET WORLD', amount: 120, categoryId: goods },
      { date: '2027-02-10', description: 'GADGET WORLD', amount: -120, categoryId: other },
    ] });
    expect(res.ok).toBe(true);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE type = 'budget_exceeded'").get()).toEqual({ n: 0 });
  });
});
