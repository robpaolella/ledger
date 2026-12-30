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

// What the drawer does: answer None of these about the suggestions it displayed.
const dismiss = async (creditId: number) => {
  const panel = (await api('GET', `/refunds/${creditId}`)).body.data;
  return api('POST', `/refunds/${creditId}/dismiss`, { candidateIds: (panel?.candidates ?? []).map((c: { id: number }) => c.id) });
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

  it('agree across Apple Pay and Google Pay forms and a word that is not first', () => {
    expect(svc.sellerNamesAgree('AplPay TARGET', 'TARGET T-1234 SAN DIEGO CA')).toBe(true);
    expect(svc.sellerNamesAgree('GglPay TST* HARBOR GRILL', 'HARBOR GRILL REFUND')).toBe(true);
  });

  it('do not agree on filler words, a trivially short name, or different sellers', () => {
    expect(svc.sellerNamesAgree('THE STORE', 'THE STORE')).toBe(false);
    expect(svc.sellerNamesAgree('AB', 'AB CLEANERS')).toBe(false);
    expect(svc.sellerNamesAgree('TARGET', 'WALGREENS')).toBe(false);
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
    const order = '113-0000003-0000003';
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(order);
    const purchase = add('visa', '2026-10-08', 'AMZN Mktp US*SOLO01', 18.0, 'Pets');
    sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, 18)').run(purchase, order);
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-10-25', -18, ?, 1)").run(order);
    const sameCard = add('visa', '2026-10-25', 'AMZN Mktp US*SOLO02', -18.0, null);
    expect(svc.assessCredit(sqlite, sameCard)!).toMatchObject({ tier: 'order' });
    sqlite.prepare('DELETE FROM transactions WHERE id = ?').run(sameCard);
    const otherCardCredit = add('mc', '2026-10-25', 'AMZN Mktp US*SOLO03', -18.0, null);
    expect(svc.assessCredit(sqlite, otherCardCredit)!.tier).toBe('suggest');
  });

  it('a charge whose recorded card contradicts the credit account names no order', () => {
    const order = '113-0000004-0000004';
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(order);
    const purchase = add('visa', '2026-10-08', 'AMZN Mktp US*CARD01', 21.0, 'Pets');
    sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, 21)').run(purchase, order);
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, payment_method, is_refund) VALUES ('2026-10-26', -21, ?, 'Mastercard ending in 5555', 1)").run(order);
    const credit = add('visa', '2026-10-26', 'AMZN Mktp US*CARD02', -21.0, null);
    expect(svc.assessCredit(sqlite, credit)!.tier).toBe('suggest');
    expect(svc.pairNewCredits(sqlite, [credit])).toEqual({ paired: 0, asked: 1 });
    expect(linkCount(credit)).toBe(0);
  });

  it('two Amazon credits of the same size and date cannot both claim one refund charge', () => {
    const order = '113-0000005-0000005';
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(order);
    const purchase = add('visa', '2026-10-08', 'AMZN Mktp US*TWIN01', 26.0, 'Pets');
    sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, 26)').run(purchase, order);
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-10-27', -26, ?, 1)").run(order);
    const a = add('visa', '2026-10-27', 'AMZN Mktp US*TWIN02', -26.0, null);
    const b = add('visa', '2026-10-27', 'AMZN Mktp US*TWIN03', -26.0, null);
    expect([svc.assessCredit(sqlite, a)!.tier, svc.assessCredit(sqlite, b)!.tier]).toEqual(['suggest', 'suggest']);
    expect(svc.pairNewCredits(sqlite, [a, b])).toEqual({ paired: 0, asked: 2 });
    expect([linkCount(a), linkCount(b)]).toEqual([0, 0]);
  });

  it('a rival credit at the far edge of the date window still blocks the claim from both sides', () => {
    const order = '113-0000007-0000007';
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(order);
    const purchase = add('visa', '2026-10-08', 'AMZN Mktp US*EDGE01', 29.0, 'Pets');
    sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, 29)').run(purchase, order);
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-11-10', -29, ?, 1)").run(order);
    const early = add('visa', '2026-11-07', 'AMZN Mktp US*EDGE02', -29.0, null); // charge date minus 3
    const late = add('visa', '2026-11-14', 'AMZN Mktp US*EDGE03', -29.0, null);  // charge date plus 4
    expect(svc.assessCredit(sqlite, early)!.tier).toBe('suggest');
    expect(svc.assessCredit(sqlite, late)!.tier).toBe('suggest');
    expect(svc.pairNewCredits(sqlite, [early, late])).toEqual({ paired: 0, asked: 2 });
    expect([linkCount(early), linkCount(late)]).toEqual([0, 0]);
  });

  it('a credit whose order has no purchase in reach is never paired automatically, even beside an exact same-seller charge', () => {
    const order = '113-0000006-0000006';
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, '2026-10-01', 0, '{}', '2026-12-01')").run(order);
    add('visa', '2026-10-08', 'AMZN Mktp US*EXACT01', 33.0, 'Pets');
    sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-10-28', -33, ?, 1)").run(order);
    const credit = add('visa', '2026-10-28', 'AMZN Mktp US*EXACT02', -33.0, null);
    expect(svc.assessCredit(sqlite, credit)!.tier).toBe('suggest');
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
    expect((await api('PUT', `/transactions/${credit}`, { categoryId: cat.Streaming })).status).toBe(200);
    expect((await api('PUT', `/transactions/${credit}`, { splits: [{ categoryId: cat.Streaming, amount: -10 }, { categoryId: cat.Gifts, amount: -7.99 }] })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(credit)).toEqual({ n: 2 });
    expect((await api('POST', '/transactions/bulk-update', { ids: [credit], updates: { categoryId: cat.Streaming } })).status).toBe(200);
    expect((await api('POST', '/reviews/flag', { transactionId: credit, note: 'look again' })).status).toBeLessThan(300);
    expect(review(credit)).toEqual({ status: 'open', reason: 'possible_refund' });
    expect(needsReview(credit)).toBe(1);
  });

  it('closes when the credit turns into a purchase, and an answered question cannot be reopened', async () => {
    const c = add('visa', '2026-11-23', 'HULU', -17.99, 'Streaming');
    svc.pairNewCredits(sqlite, [c]);
    expect(review(c)?.status).toBe('open');
    expect((await api('PUT', `/transactions/${c}`, { amount: 17.99 })).status).toBe(200);
    expect(review(c)?.status).toBe('resolved');
    expect(needsReview(c)).toBe(0);
    const reopenInvalid = await api('PATCH', `/reviews/${c}`, { status: 'open' });
    expect(reopenInvalid.status).toBe(400);
    expect(review(c)?.status).toBe('resolved');

    const d = add('visa', '2026-11-24', 'HULU', -17.99, 'Streaming');
    svc.pairNewCredits(sqlite, [d]);
    expect((await dismiss(d)).status).toBe(200);
    const reopen = await api('PATCH', `/reviews/${d}`, { status: 'open' });
    expect(reopen.status).toBe(400);
    expect(review(d)?.status).toBe('resolved');
  });

  it('is still answerable when its candidates have gone', async () => {
    const lone = add('visa', '2026-11-22', 'HULU', -17.99, 'Streaming');
    svc.pairNewCredits(sqlite, [lone]);
    sqlite.prepare('UPDATE transactions SET date = ? WHERE id IN (?, ?)').run('2025-01-01', purchaseA, purchaseB);
    const panel = (await api('GET', `/refunds/${lone}`)).body.data;
    expect(panel).toMatchObject({ state: 'question', candidates: [] });
    expect((await dismiss(lone)).status).toBe(200);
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

describe('three nearest across accounts', () => {
  it('orders a whole-amount charge on another account beside same-account partial ones, by date', () => {
    const near = add('visa', '2026-11-20', 'ETSY SHOP', 40.0, 'Gifts');       // same account, larger
    const other = add('mc', '2026-11-10', 'ETSY SHOP', 15.0, 'Gifts');        // other account, whole amount
    const far = add('visa', '2026-10-01', 'ETSY SHOP', 50.0, 'Gifts');        // same account, larger, farthest
    const credit = add('visa', '2026-11-25', 'ETSY SHOP', -15.0, null);
    const v = svc.assessCredit(sqlite, credit)!;
    expect(v.tier).toBe('suggest');
    expect(v.candidates.map((c) => c.id)).toEqual([near, other, far]);
  });
});

describe('suggestions are only eligible charges', () => {
  it('two older exact charges on the credit card beat three nearer partial charges on other cards', () => {
    const e1 = add('visa', '2026-08-01', 'PLAZA STORE', 25.0, 'Gifts');
    const e2 = add('visa', '2026-08-10', 'PLAZA STORE', 25.0, 'Gifts');
    add('mc', '2026-09-01', 'PLAZA STORE', 40.0, 'Gifts');
    add('mc', '2026-09-05', 'PLAZA STORE', 40.0, 'Gifts');
    add('mc', '2026-09-10', 'PLAZA STORE', 40.0, 'Gifts');
    const credit = add('visa', '2026-09-15', 'PLAZA STORE', -25.0, null);
    const v = svc.assessCredit(sqlite, credit)!;
    expect(v.tier).toBe('suggest');
    expect(v.candidates.map((c) => c.id)).toEqual([e2, e1]);
  });
});

describe('equal split parts', () => {
  const part = (purchase: number, categoryId: number, amount: number) =>
    sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount) VALUES (?, ?, ?)').run(purchase, categoryId, amount);

  it('are not copied when two equal parts file differently, or the equal part is not an expense', () => {
    const p = add('visa', '2026-09-01', 'BULK STORE', 40, null);
    part(p, category('Gifts'), 20); part(p, category('Misc'), 20);
    const c = add('visa', '2026-09-05', 'BULK STORE', -20, 'Misc');
    expect(svc.categoryToCopy(sqlite, p, -20, c)).toBeNull();

    const incomeCat = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Inv', 'Side income', 'Inv: Side income', 'income')").run().lastInsertRowid);
    const q = add('visa', '2026-09-01', 'MIXED STORE', 30, null);
    part(q, incomeCat, 10); part(q, category('Gifts'), 20);
    expect(svc.categoryToCopy(sqlite, q, -10, c)).toBeNull();
    expect(svc.categoryToCopy(sqlite, q, -20, c)).toBe(cat.Gifts);
  });

  it('are not offered as the proposed category for a credit that already has its own parts', () => {
    const p = add('visa', '2026-09-01', 'PART STORE', 50, null);
    part(p, category('Gifts'), 20); part(p, category('Misc'), 30);
    const c = add('visa', '2026-09-05', 'PART STORE', -20, null);
    sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount) VALUES (?, ?, -12), (?, ?, -8)').run(c, cat.Misc, c, cat.Gifts);
    expect(svc.categoryToCopy(sqlite, p, -20, c)).toBeNull();
  });

  it('copy across a month boundary and leave both amounts and dates alone', () => {
    const p = add('visa', '2026-10-30', 'MONTH STORE', 60, null);
    part(p, category('Gifts'), 25); part(p, category('Misc'), 35);
    const c = add('visa', '2026-11-03', 'MONTH STORE', -25, null);
    expect(svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' })).toMatchObject({ ok: true, categoryId: cat.Gifts });
    expect(sqlite.prepare('SELECT date, amount FROM transactions WHERE id IN (?, ?) ORDER BY id').all(p, c)).toEqual([{ date: '2026-10-30', amount: 60 }, { date: '2026-11-03', amount: -25 }]);
  });
});

describe('every credit on an edited purchase is rechecked', () => {
  it('editing only the second credit above what is left on the purchase unlinks that credit and keeps the first', async () => {
    const p = add('visa', '2026-09-01', 'DESK CO', 100, 'Furnishings');
    const c1 = add('visa', '2026-09-05', 'DESK CO', -50, 'Misc');
    const c2 = add('visa', '2026-09-06', 'DESK CO', -30, 'Misc');
    svc.linkRefund(sqlite, { creditId: c1, purchaseId: p, by: 'manual' });
    svc.linkRefund(sqlite, { creditId: c2, purchaseId: p, by: 'manual' });
    expect((await api('PUT', `/transactions/${c2}`, { amount: -70 })).status).toBe(200);
    expect([linkCount(c1), linkCount(c2)]).toEqual([1, 0]);
    expect(catOf(c2)).toBe(cat.Misc);
  });

  it('a note saved after an over-cap amount edit, sending only the note, leaves the restored category and Review alone', async () => {
    const p = add('visa', '2026-09-01', 'NOTE SHOP', 60, 'Furnishings');
    const c = add('visa', '2026-09-05', 'NOTE SHOP', -30, null);
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    expect(catOf(c)).toBe(cat.Furnishings);
    expect((await api('PUT', `/transactions/${c}`, { amount: -90 })).status).toBe(200);
    expect(linkCount(c)).toBe(0);
    expect(catOf(c)).toBeNull();
    expect(review(c)?.status).toBe('open');
    expect((await api('PUT', `/transactions/${c}`, { note: 'called the store' })).status).toBe(200);
    expect(catOf(c)).toBeNull();
    expect(review(c)?.status).toBe('open');
    expect(needsReview(c)).toBe(1);
    expect(linkCount(c)).toBe(0);
    expect(sqlite.prepare('SELECT note FROM transactions WHERE id = ?').get(c)).toEqual({ note: 'called the store' });
  });

  it('a note-only save after a date correction keeps the corrected date and the pair state it produced', async () => {
    const p = add('visa', '2026-10-30', 'DATE SHOP', 40, 'Furnishings');
    const c = add('visa', '2026-11-02', 'DATE SHOP', -40, null);
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    expect((await api('PUT', `/transactions/${c}`, { date: '2026-10-29' })).status).toBe(200);
    expect(linkCount(c)).toBe(0);
    expect(catOf(c)).toBeNull();
    expect((await api('PUT', `/transactions/${c}`, { note: 'later note' })).status).toBe(200);
    expect(sqlite.prepare('SELECT date, note FROM transactions WHERE id = ?').get(c)).toEqual({ date: '2026-10-29', note: 'later note' });
    expect(linkCount(c)).toBe(0);
    expect(catOf(c)).toBeNull();
  });

  it('a split saved after a date correction, and a note after Unsplit, send only what they change', async () => {
    const p = add('visa', '2026-10-30', 'SPLIT SHOP', 40, 'Furnishings');
    const c = add('visa', '2026-11-02', 'SPLIT SHOP', -40, null);
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    expect((await api('PUT', `/transactions/${c}`, { date: '2026-10-29' })).status).toBe(200);
    expect(linkCount(c)).toBe(0);
    const legs = [{ categoryId: category('Misc'), amount: -25 }, { categoryId: category('Furnishings'), amount: -15 }];
    expect((await api('PUT', `/transactions/${c}`, { splits: legs })).status).toBe(200);
    expect(sqlite.prepare('SELECT date, amount FROM transactions WHERE id = ?').get(c)).toEqual({ date: '2026-10-29', amount: -40 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(c)).toEqual({ n: 2 });
    expect((await api('PUT', `/transactions/${c}`, { note: 'on a split' })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(c)).toEqual({ n: 2 });
    expect((await api('PUT', `/transactions/${c}`, { categoryId: category('Misc') })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(c)).toEqual({ n: 0 });
    expect((await api('PUT', `/transactions/${c}`, { note: 'after unsplit' })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_splits WHERE transaction_id = ?').get(c)).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT date, amount, note, category_id FROM transactions WHERE id = ?').get(c)).toEqual({ date: '2026-10-29', amount: -40, note: 'after unsplit', category_id: cat.Misc });
  });

  it('a credit moved to a transfer category loses its pair', async () => {
    const transferCat = (sqlite.prepare("SELECT id FROM categories WHERE type = 'transfer' LIMIT 1").get() as { id: number }).id;
    const p = add('visa', '2026-09-01', 'LAMP CO', 45, 'Furnishings');
    const c = add('visa', '2026-09-05', 'LAMP CO', -45, 'Misc');
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    expect((await api('PUT', `/transactions/${c}`, { categoryId: transferCat })).status).toBe(200);
    expect(linkCount(c)).toBe(0);
  });
});

describe('budget alerts after pairs are freed', () => {
  it('deleting a purchase that held a refund re-checks the credit month', async () => {
    const furn = category('BudgetedFurn');
    sqlite.prepare('INSERT INTO budgets (category_id, month, amount, override) VALUES (?, ?, 50, 0)').run(furn, '2027-04');
    const march = add('visa', '2027-03-10', 'RUG CO', 30, 'BudgetedFurn');
    add('visa', '2027-04-02', 'SOFA CO', 60, 'BudgetedFurn');
    const credit = add('visa', '2027-04-12', 'RUG CO', -20, 'OtherSpend');
    svc.linkRefund(sqlite, { creditId: credit, purchaseId: march, by: 'manual' });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?").get(`budget_exceeded:${furn}:2027-04`)).toEqual({ n: 0 });
    expect((await api('DELETE', `/transactions/${march}`)).status).toBe(200);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?").get(`budget_exceeded:${furn}:2027-04`)).toEqual({ n: 1 });
  });
});

describe('budget months left by bulk writes', () => {
  const alerts = (cid: number, m: string) => (sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?').get(`budget_exceeded:${cid}:${m}`) as { n: number }).n;
  const setup = (name: string, month: string) => {
    const c = category(name);
    sqlite.prepare('INSERT INTO budgets (category_id, month, amount, override) VALUES (?, ?, 50, 0)').run(c, month);
    const buy = add('visa', `${month}-02`, `${name} SHOP`, 60, name);
    const credit = add('visa', `${month}-12`, `${name} SHOP`, -20, null);
    svc.linkRefund(sqlite, { creditId: credit, purchaseId: buy, by: 'manual' });
    return { c, credit };
  };

  it('bulk delete of a paired credit re-checks the month it left', async () => {
    const { c, credit } = setup('BulkDelA', '2027-06');
    expect(alerts(c, '2027-06')).toBe(0);
    expect((await api('POST', '/transactions/bulk-delete', { ids: [credit] })).status).toBe(200);
    expect(alerts(c, '2027-06')).toBe(1);
  });

  it('bulk date move of a paired credit re-checks the month it left', async () => {
    const { c, credit } = setup('BulkMoveA', '2027-07');
    expect(alerts(c, '2027-07')).toBe(0);
    expect((await api('POST', '/transactions/bulk-update', { ids: [credit], updates: { date: '2027-08-03' } })).status).toBe(200);
    expect(alerts(c, '2027-07')).toBe(1);
  });
});

describe('a category rule applied to existing rows', () => {
  it('unlinks a pair whose purchase it files as a transfer, and closes a refund question on a credit it files as a transfer', async () => {
    const rules = (await import('../src/routes/categoryRules.js')).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { userId: owner, username: 'o', displayName: 'o', role: 'owner' }; next(); });
    app.use('/category-rules', rules);
    const srv = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/category-rules`;
      const transferCat = (sqlite.prepare("SELECT id FROM categories WHERE type = 'transfer' LIMIT 1").get() as { id: number }).id;
      const p = add('visa', '2027-02-01', 'RULEMART PURCHASE', 35, 'Gifts');
      const c = add('visa', '2027-02-05', 'RULEMART PURCHASE', -35, null);
      svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
      const q1 = add('visa', '2027-02-06', 'RULEMART OTHER', 11, 'Gifts');
      const q2 = add('visa', '2027-02-07', 'RULEMART OTHER', 11, 'Gifts');
      const asked = add('visa', '2027-02-08', 'RULEMART OTHER', -11, null);
      expect(svc.pairNewCredits(sqlite, [asked])).toEqual({ paired: 0, asked: 1 });
      expect(linkCount(c)).toBe(1);
      expect(review(asked)).toEqual({ status: 'open', reason: 'possible_refund' });
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchType: 'contains', pattern: 'RULEMART', categoryId: transferCat, applyToExisting: true }) });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { data: { affected: number } }).data.affected).toBe(5);
      expect([catOf(p), catOf(c), catOf(q1), catOf(q2), catOf(asked)]).toEqual(Array(5).fill(transferCat));
      expect(linkCount(c)).toBe(0);
      expect(review(asked)?.status).toBe('resolved');
    } finally { srv.close(); }
  });

  it('applies to more rows than one query can bind, still unlinking a paired purchase among them', async () => {
    const rules = (await import('../src/routes/categoryRules.js')).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { userId: owner, username: 'o', displayName: 'o', role: 'owner' }; next(); });
    app.use('/category-rules', rules);
    const srv = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/category-rules`;
      const transferCat = (sqlite.prepare("SELECT id FROM categories WHERE type = 'transfer' LIMIT 1").get() as { id: number }).id;
      const p = add('visa', '2027-03-01', 'BIGRULE PURCHASE', 35, 'Gifts');
      const c = add('visa', '2027-03-05', 'BIGRULE PURCHASE', -35, null);
      svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
      const ins = sqlite.prepare("INSERT INTO transactions (account_id, date, description, bank_description, amount) VALUES (?, '2027-03-10', ?, ?, 1)");
      sqlite.transaction(() => { for (let i = 0; i < 11000; i++) ins.run(acct.visa, `BIGRULE ROW ${i}`, `BIGRULE ROW ${i}`); })();
      expect(linkCount(c)).toBe(1);
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchType: 'contains', pattern: 'BIGRULE', categoryId: transferCat, applyToExisting: true }) });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { data: { affected: number } }).data.affected).toBe(11002);
      expect(linkCount(c)).toBe(0);
    } finally { srv.close(); }
  });
});

describe('the production bank sync commit', () => {
  it('pairs a sure refund, asks about an unsure one, and checks budgets only after both are filed', async () => {
    const { commitSync } = await import('../src/services/simplefinSync.js');
    const gifts = category('Gifts');
    sqlite.prepare('INSERT INTO budgets (category_id, month, amount, override) VALUES (?, ?, 50, 0)').run(gifts, '2027-05');
    const row = (id: string, date: string, text: string, amount: number, categoryId?: number) =>
      ({ simplefinId: id, accountId: acct.visa, date, description: text, rawDescription: text, amount, ...(categoryId ? { categoryId } : {}) });
    const rows = [
      row('inv-a', '2027-05-02', 'SYNC SHOP', 44, gifts),
      row('inv-x', '2027-05-03', 'SYNC EXTRA', 20, gifts),
      row('inv-b', '2027-05-09', 'SYNC SHOP', -44),
      row('inv-c', '2027-05-04', 'TWIN SHOP', 12),
      row('inv-d', '2027-05-05', 'TWIN SHOP', 12),
      row('inv-e', '2027-05-10', 'TWIN SHOP', -12),
    ];
    expect(commitSync({ transactions: rows }).transactionsImported).toBe(6);
    const idOf = (sid: string) => (sqlite.prepare('SELECT id FROM transactions WHERE simplefin_transaction_id = ?').get(sid) as { id: number }).id;
    expect(linkCount(idOf('inv-b'))).toBe(1);
    expect(catOf(idOf('inv-b'))).toBe(gifts);
    expect(linkCount(idOf('inv-e'))).toBe(0);
    expect(review(idOf('inv-e'))).toEqual({ status: 'open', reason: 'possible_refund' });
    // 44 + 20 = 64 of Gifts is over the 50 budget until the 44 refund is filed there: net 20.
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?').get(`budget_exceeded:${gifts}:2027-05`)).toEqual({ n: 0 });
  });
});

describe('boot-time transfer linking', () => {
  it('re-checks the budget of a past month whose credit a transfer link freed', async () => {
    const { runMigrations } = await import('../src/db/migrate.js');
    const boot = category('BootBudgeted');
    sqlite.prepare('INSERT INTO budgets (category_id, month, amount, override) VALUES (?, ?, 50, 0)').run(boot, '2027-09');
    const p = add('visa', '2027-09-02', 'BOOT SHOP', 60, 'BootBudgeted');
    const c = add('visa', '2027-09-10', 'BOOT SHOP', -20, null);
    svc.linkRefund(sqlite, { creditId: c, purchaseId: p, by: 'manual' });
    const key = `budget_exceeded:${boot}:2027-09`;
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?').get(key)).toEqual({ n: 0 });
    const other = add('chk', '2027-09-02', 'BOOT MOVE', -60, null);
    sqlite.prepare("INSERT INTO transfer_links (from_transaction_id, to_transaction_id, amount, linked_by, status) VALUES (?, ?, 60, 'manual', 'linked')").run(p, other);
    runMigrations(sqlite);
    expect(linkCount(c)).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM notifications WHERE dedupe_key = ?').get(key)).toEqual({ n: 1 });
  });
});

describe('a database from before the feature', () => {
  it('boots twice through the whole migration chain, recreating the table and leaving rows alone', async () => {
    const { runMigrations } = await import('../src/db/migrate.js');
    sqlite.exec('DROP TABLE refund_links');
    const rows = () => sqlite.prepare('SELECT id, date, amount, category_id FROM transactions ORDER BY id').all();
    const before = rows();
    runMigrations(sqlite);
    runMigrations(sqlite);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'refund_links'").get()).toEqual({ name: 'refund_links' });
    expect(rows()).toEqual(before);
  });
});
