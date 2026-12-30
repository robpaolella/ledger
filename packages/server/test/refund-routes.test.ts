import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// What a person sees through the API: the panel's Refund section, the Review item that asks,
// Approve all leaving questions alone, the Refunds filter, and the automatic-pairing switch.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-refund-routes-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');

let sqlite: Database.Database;
let server: Server;
let base = '';
let role: 'owner' | 'member' = 'owner';
let visa = 0;
const cat: Record<string, number> = {};
const id: Record<string, number> = {};

const api = async (method: string, url: string, body?: unknown) => {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string; total?: number } }; // eslint-disable-line @typescript-eslint/no-explicit-any
};

// What the drawer does: answer None of these about the suggestions it displayed.
const dismiss = async (creditId: number) => {
  const panel = (await api('GET', `/refunds/${creditId}`)).body.data;
  return api('POST', `/refunds/${creditId}/dismiss`, { candidateIds: (panel?.candidates ?? []).map((c: { id: number }) => c.id) });
};

function txn(key: string, date: string, text: string, amount: number, categoryName: string | null) {
  id[key] = Number(sqlite.prepare('INSERT INTO transactions (account_id, date, description, bank_description, category_id, merchant_id, amount) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(visa, date, text, text, categoryName ? cat[categoryName] : null, merchants.resolveMerchantId(text, sqlite), amount).lastInsertRowid);
}
let merchants: typeof import('../src/db/merchants.js');

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  (await import('../src/db/migrate.js')).runMigrations(sqlite);
  merchants = await import('../src/db/merchants.js');
  const owner = Number(sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('o', 'x', 'Owner', 'owner')").run().lastInsertRowid);
  const member = Number(sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES ('m', 'x', 'Member', 'member')").run().lastInsertRowid);
  visa = Number(sqlite.prepare("INSERT INTO accounts (name, type, classification, owner, last_four) VALUES ('Visa', 'credit', 'liability', 'owner', '2222')").run().lastInsertRowid);
  sqlite.prepare('INSERT INTO account_owners (account_id, user_id) VALUES (?, ?)').run(visa, owner);
  for (const n of ['Streaming', 'Appliances', 'Furnishings']) {
    cat[n] = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Routes', ?, ?, 'expense')").run(n, `Routes: ${n}`).lastInsertRowid);
  }
  txn('nf1', '2026-10-05', 'NETFLIX.COM', 15.49, 'Streaming');
  txn('nf2', '2026-11-05', 'NETFLIX.COM', 15.49, 'Streaming');
  txn('nf3', '2026-12-05', 'NETFLIX.COM', 15.49, 'Streaming');
  txn('nfRefund', '2026-12-08', 'NETFLIX.COM', -15.49, null);
  txn('bb', '2026-11-02', 'BEST BUY 00012 SAN DIEGO CA', 129.99, 'Appliances');
  txn('bbRefund', '2026-11-09', 'BEST BUY 00012 REFUND', -129.99, null);
  txn('noise', '2026-12-05', 'WALGREENS #3321', -49.99, null);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { userId: role === 'owner' ? owner : member, username: role, displayName: role, role };
    next();
  });
  app.use('/refunds', (await import('../src/routes/refunds.js')).default);
  app.use('/reviews', (await import('../src/routes/reviews.js')).default);
  app.use('/transactions', (await import('../src/routes/transactions.js')).default);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('a new credit', () => {
  it('pairs a sure refund by itself and asks about an unsure one', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    expect(pairNewCredits(sqlite, [id.bbRefund, id.nfRefund, id.noise])).toEqual({ paired: 1, asked: 1 });

    const paired = (await api('GET', `/refunds/${id.bbRefund}`)).body.data;
    expect(paired).toMatchObject({ role: 'credit', state: 'paired', linkedBy: 'auto', categoryCopied: { subName: 'Appliances' } });
    expect(paired.purchase.id).toBe(id.bb);

    const purchase = (await api('GET', `/refunds/${id.bb}`)).body.data;
    expect(purchase).toMatchObject({ role: 'purchase', status: 'refunded', refunded: 129.99 });

    const asked = (await api('GET', `/refunds/${id.nfRefund}`)).body.data;
    expect(asked.state).toBe('question');
    expect(asked.candidates.map((c: { id: number }) => c.id)).toEqual([id.nf3, id.nf2, id.nf1]);
    expect(asked.reason).toBe('3 Netflix charges have this amount');

    expect((await api('GET', `/refunds/${id.noise}`)).body.data).toMatchObject({ role: 'credit', state: 'unpaired' });
  });

  it('tags both rows in the transaction list', async () => {
    const list = (await api('GET', '/transactions?limit=50')).body.data as { id: number; refundTag: string | null }[];
    const tag = (key: string) => list.find((t) => t.id === id[key])?.refundTag;
    expect([tag('bbRefund'), tag('bb'), tag('nfRefund')]).toEqual(['refund', 'refunded', null]);
  });

  it('lists the question in Review with its reason and counts it', async () => {
    const queue = (await api('GET', '/reviews?status=open')).body.data as { reason: string; note: string; transaction: { id: number } }[];
    expect(queue.find((r) => r.transaction.id === id.nfRefund)).toMatchObject({ reason: 'possible_refund', note: '3 Netflix charges have this amount' });
    expect((await api('GET', '/reviews/count')).body.data.open).toBeGreaterThanOrEqual(1);
  });

  it('keeps the question when everything is approved, and says why', async () => {
    const one = await api('POST', '/reviews/resolve', { transactionId: id.nfRefund });
    expect(one.status).toBe(400);
    expect(one.body.error).toMatch(/Answer the refund question first/);
    // Approve all: the categorized one clears, the question stays.
    const many = await api('POST', '/reviews/resolve', { transactionIds: [id.nfRefund, id.nf1] });
    expect(many.body.data).toEqual({ resolved: 1, needsCategory: 0 });
    expect((await api('PATCH', `/reviews/${id.nfRefund}`, { status: 'resolved' })).status).toBe(400);
    expect(sqlite.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(id.nfRefund)).toEqual({ status: 'open' });
  });
});

describe('the Refunds filter', () => {
  it('counts and lists Need you, Paired and Not paired', async () => {
    expect((await api('GET', '/refunds/counts')).body.data).toEqual({ need: 1, paired: 2, unpaired: 1 });
    const ids = async (kind: string) => ((await api('GET', `/transactions?refunds=${kind}&limit=50`)).body.data as { id: number }[]).map((t) => t.id).sort((a, b) => a - b);
    expect(await ids('need')).toEqual([id.nfRefund]);
    expect(await ids('paired')).toEqual([id.bb, id.bbRefund].sort((a, b) => a - b));
    expect(await ids('unpaired')).toEqual([id.noise]);
    expect(await ids('need,unpaired')).toEqual([id.nfRefund, id.noise].sort((a, b) => a - b));
  });
});

describe('answering', () => {
  it('Pair answers the question, closes the Review item and copies the category', async () => {
    const res = await api('POST', `/refunds/${id.nfRefund}/pair`, { purchaseId: id.nf3 });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ ok: true, categoryId: cat.Streaming });
    expect(sqlite.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(id.nfRefund)).toEqual({ status: 'resolved' });
  });

  it('Unlink restores the earlier category and keeps the pair declined', async () => {
    const res = await api('DELETE', `/refunds/${id.bbRefund}`);
    expect(res.status).toBe(200);
    expect(sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(id.bbRefund)).toEqual({ category_id: null });
    const after = (await api('GET', `/refunds/${id.bbRefund}`)).body.data;
    expect(after.state).toBe('unpaired');
    expect(after.reason).toMatch(/You unlinked this credit from/);
    expect((await api('DELETE', `/refunds/${id.bbRefund}`)).status).toBe(404);
  });

  it('"None of these" keeps the credit separate and stops the question', async () => {
    const { pairNewCredits } = await import('../src/services/refundPairing.js');
    await api('DELETE', `/refunds/${id.nfRefund}`);
    pairNewCredits(sqlite, [id.nfRefund]);
    expect((await api('GET', `/refunds/${id.nfRefund}`)).body.data.state).toBe('question');
    expect((await dismiss(id.nfRefund)).status).toBe(200);
    expect(pairNewCredits(sqlite, [id.nfRefund])).toEqual({ paired: 0, asked: 0 });
    expect((await api('GET', `/refunds/${id.nfRefund}`)).body.data).toMatchObject({ state: 'unpaired' });
  });

  it('the picker lists purchases that fit, same seller first, and filters by search', async () => {
    txn('nfLate', '2026-12-20', 'NETFLIX.COM', -15.49, null);
    const all = (await api('GET', `/refunds/${id.nfLate}/purchases`)).body.data as { id: number; sameSeller: boolean }[];
    expect(all.map((p) => p.id).slice(0, 3)).toEqual([id.nf3, id.nf2, id.nf1]);
    expect(all.find((p) => p.id === id.bb)?.sameSeller).toBe(false);
    const hit = (await api('GET', `/refunds/${id.nfLate}/purchases?q=best`)).body.data as { id: number }[];
    expect(hit.map((p) => p.id)).toEqual([id.bb]);
    const byAmount = (await api('GET', `/refunds/${id.nfLate}/purchases?q=129.99`)).body.data as { id: number }[];
    expect(byAmount.map((p) => p.id)).toEqual([id.bb]);
  });

  it('the picker does not offer a purchase the credit was unlinked from or answered None of these about', async () => {
    const forBestBuy = (await api('GET', `/refunds/${id.bbRefund}/purchases`)).body.data as { id: number }[];
    expect(forBestBuy.map((p) => p.id)).not.toContain(id.bb);
    const forNetflix = (await api('GET', `/refunds/${id.nfRefund}/purchases`)).body.data as { id: number }[];
    expect(forNetflix.map((p) => p.id)).toEqual([id.bb]);
  });

  it('refuses a refund larger than its purchase', async () => {
    const res = await api('POST', `/refunds/${id.bbRefund}/pair`, { purchaseId: id.nf1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not big enough/);
  });
});

describe('the automatic pairing switch', () => {
  it('is on by default and only an administrator changes it', async () => {
    expect((await api('GET', '/refunds/settings')).body.data).toEqual({ autoPair: true });
    role = 'member';
    expect((await api('PUT', '/refunds/settings', { autoPair: false })).status).toBe(403);
    role = 'owner';
    expect((await api('PUT', '/refunds/settings', { autoPair: false })).body.data).toEqual({ autoPair: false });
    expect((await api('GET', '/refunds/settings')).body.data).toEqual({ autoPair: false });
    await api('PUT', '/refunds/settings', { autoPair: true });
  });
});

describe('Not paired includes credits that can be linked by hand', () => {
  it('lists a payment-app credit and an income-coded credit, but not a transfer-category credit', async () => {
    const incomeCat = Number(sqlite.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Routes', 'Side income', 'Routes: Side income', 'income')").run().lastInsertRowid);
    const transferCat = (sqlite.prepare("SELECT id FROM categories WHERE type = 'transfer' LIMIT 1").get() as { id: number }).id;
    txn('paypalCredit', '2026-12-12', 'PAYPAL INST XFER', -20, null);
    txn('incomeCredit', '2026-12-13', 'MISFILED STORE REFUND', -21, null);
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(incomeCat, id.incomeCredit);
    txn('transferCredit', '2026-12-14', 'MOVE FROM SAVINGS', -22, null);
    sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(transferCat, id.transferCredit);
    const ids = ((await api('GET', '/transactions?refunds=unpaired&limit=500')).body.data as { id: number }[]).map((t) => t.id);
    expect(ids).toContain(id.paypalCredit);
    expect(ids).toContain(id.incomeCredit);
    expect(ids).not.toContain(id.transferCredit);
    expect((await api('GET', `/refunds/${id.paypalCredit}`)).body.data).toMatchObject({ role: 'credit', state: 'unpaired' });
  });
});

describe('the picker in a crowded window', () => {
  it('lists same-seller purchases ahead of thousands of newer unrelated ones', async () => {
    const ins = sqlite.prepare('INSERT INTO transactions (account_id, date, description, bank_description, amount) VALUES (?, ?, ?, ?, 100)');
    sqlite.transaction(() => {
      for (let i = 0; i < 3100; i++) ins.run(visa, `2026-12-${String(10 + (i % 17)).padStart(2, '0')}`, `FILLER ${i}`, `FILLER ${i}`);
    })();
    txn('crowdCredit', '2026-12-28', 'NETFLIX.COM', -15.49, null);
    const list = (await api('GET', `/refunds/${id.crowdCredit}/purchases`)).body.data as { id: number; sameSeller: boolean }[];
    expect(list.slice(0, 2).map((p) => p.id)).toEqual([id.nf3, id.nf2]);
    expect(list.slice(0, 2).every((p) => p.sameSeller)).toBe(true);
  });
});
