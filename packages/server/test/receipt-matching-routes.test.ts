import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import express from 'express';
import sharp from 'sharp';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Intent (LEDG-41 receipt-matching, LEDG-49): people with Edit transactions can pick, confirm, unmatch
// and correct a receipt's match; everyone signed in can read it with its clues; a receipt is never
// attached by the app itself (an import never links one, whatever an old stored setting says), and
// a matching failure never fails the import. Runs the real routes and auth on a scratch database.
// The one outside boundary of the reader is the local AI model: tests stand in for it here and nowhere else.
const model = vi.hoisted(() => ({ read: null as null | Record<string, unknown> }));
vi.mock('../src/services/receiptAi.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/receiptAi.js')>()),
  verifiedVision: async () => (model.read ? { baseUrl: 'http://127.0.0.1:1', model: 'stand-in', timeoutMs: 1000 } : null),
  readWithVision: async () => model.read,
  categorizeItems: async () => new Map<number, number>(),
}));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-receipt-matching-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
process.env.JWT_SECRET = 'receipt-matching-test-secret';

let sqlite: Database.Database;
let server: Server;
let base = '';
const tokens: Record<string, string> = {};
let johnVisa = 0;
let janeVisa = 0;

async function call(who: string | null, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { data?: unknown; error?: string } };
}

const receipt = (r: { store?: string; date?: string; total?: number | null; digits?: string | null; readStatus?: string } = {}): number =>
  Number(sqlite.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, card_last_four, tender) VALUES ('open', ?, ?, ?, ?, ?, 'card')
  `).run(r.readStatus ?? 'read', r.store ?? 'Sample Tacos', r.date ?? '2026-12-18', r.total === undefined ? 25.7 : r.total, r.digits === undefined ? '6650' : r.digits).lastInsertRowid);
const charge = (accountId: number, date: string, amount: number, text: string): number =>
  Number(sqlite.prepare('INSERT INTO transactions (account_id, date, description, bank_description, amount) VALUES (?, ?, ?, ?, ?)').run(accountId, date, text, text, amount).lastInsertRowid);

beforeAll(async () => {
  // The look-back is 60 days from today, so the fixed December 2026 dates below need a fixed today.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
  ({ sqlite } = await import('../src/db/index.js'));
  const { runMigrations } = await import('../src/db/migrate.js');
  runMigrations(sqlite);
  const { authenticate } = await import('../src/middleware/auth.js');
  const { getJwtSecret } = await import('../src/utils/jwt.js');
  const addUser = sqlite.prepare("INSERT INTO users (username, password_hash, display_name, role) VALUES (?, 'x', ?, ?)");
  const grant = sqlite.prepare('INSERT INTO user_permissions (user_id, permission, granted) VALUES (?, ?, 1)');
  for (const [name, role, perms] of [['owner', 'owner', []], ['editor', 'member', ['transactions.edit']], ['viewer', 'member', []]] as [string, string, string[]][]) {
    const id = Number(addUser.run(name, name, role).lastInsertRowid);
    for (const p of perms) grant.run(id, p);
    tokens[name] = jwt.sign({ userId: id, username: name, displayName: name, role }, getJwtSecret(), { expiresIn: '1h' });
  }
  const addAccount = sqlite.prepare("INSERT INTO accounts (name, last_four, type, classification, owner) VALUES (?, ?, 'credit', 'liability', 'Sample')");
  johnVisa = Number(addAccount.run("John's Visa", '4416').lastInsertRowid);
  janeVisa = Number(addAccount.run("Jane's Visa", '5521').lastInsertRowid);

  const app = express();
  app.use(express.json());
  app.use('/api', authenticate);
  app.use('/api/receipts', (await import('../src/routes/receipts.js')).default);
  app.use('/api/reviews', (await import('../src/routes/reviews.js')).default);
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
  sqlite.exec('DELETE FROM receipt_matches; DELETE FROM receipt_match_rejections; DELETE FROM receipt_card_refusals; DELETE FROM receipts; DELETE FROM transaction_reviews; DELETE FROM transactions;');
  sqlite.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('receipts.match_auto', '1')").run();
});

describe('who may do what', () => {
  it('lets everyone signed in read candidates and settings, and only Edit transactions change a match', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt();
    expect((await call(null, 'GET', `/api/receipts/${r}/candidates`)).status).toBe(401);
    expect((await call('viewer', 'GET', `/api/receipts/${r}/candidates`)).body.data).toMatchObject([{ transactionId: t, card: 'new', store: false }]);
    expect((await call('viewer', 'GET', '/api/receipts/settings')).body.data).toEqual({ matchAuto: false });

    for (const [method, url, body] of [
      ['POST', `/api/receipts/${r}/match`, { transactionId: t }], ['POST', `/api/receipts/${r}/confirm`, {}],
      ['POST', `/api/receipts/${r}/unmatch`, {}], ['POST', `/api/receipts/${r}/not-this-card`, { accountId: null }], ['PUT', '/api/receipts/settings', { matchAuto: false }],
    ] as const) {
      expect((await call('viewer', method, url, body)).status, `${method} ${url} as viewer`).toBe(403);
      expect((await call(null, method, url, body)).status, `${method} ${url} signed out`).toBe(401);
    }
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(200);
  });
});

describe('what the Receipts screens show of the charge', () => {
  // LEDG-47: the inbox and receipt page name each fitting charge and the linked one, and show a picture per row.
  it('names the charge and its account on each candidate and on the linked match, and gives each listed receipt its first picture', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt();
    sqlite.prepare("INSERT INTO receipt_files (receipt_id, page, sha256, kind, bytes) VALUES (?, 1, ?, 'jpeg', 10), (?, 0, ?, 'jpeg', 10)").run(r, 'b'.repeat(64), r, 'a'.repeat(64));
    const first = (sqlite.prepare('SELECT id FROM receipt_files WHERE receipt_id = ? AND page = 0').get(r) as { id: number }).id;
    expect((await call('viewer', 'GET', `/api/receipts/${r}/candidates`)).body.data).toMatchObject([
      { transactionId: t, charge: { description: 'POS 8841', date: '2026-12-19', amount: 25.7, accountName: "John's Visa", accountLastFour: '4416' } },
    ]);
    expect(((await call('viewer', 'GET', '/api/receipts')).body.data as { id: number; firstFileId: number }[]).find((x) => x.id === r)?.firstFileId).toBe(first);
    const picked = await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(picked.body.data).toMatchObject({ match: { transaction: { description: 'POS 8841', accountName: "John's Visa" } } });
  });
});

describe('a person\'s pick', () => {
  it('attaches a charge whose amount differs, shows the clues and the card line, and then refuses a second link', async () => {
    const t = charge(janeVisa, '2026-12-19', 27.0, 'POS 8841');
    const r = receipt({ total: 25.7, digits: '6650' });
    const picked = await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(picked.status).toBe(200);
    expect(picked.body.data).toMatchObject({
      stage: 'matched',
      match: { transactionId: t, matchedBy: 'manual', clues: { amount: 'differs', amountDifference: 1.3, card: 'new', dateDays: 1 }, card: { clue: 'new', accountName: "Jane's Visa", how: 'picked' } },
    });
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(409);
    expect((await call('editor', 'POST', `/api/receipts/${receipt()}/match`, { transactionId: t })).status).toBe(409);
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: 999999 })).status).toBe(404);
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, {})).status).toBe(400);
  });

  it('puts the receipt back in the inbox on Unmatch, and a number it taught is forgotten', async () => {
    const t = charge(janeVisa, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 1 });
    const back = await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {});
    expect(back.body.data).toMatchObject({ match: null, stage: 'needs', reason: 'pick' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(404);
  });

  it('records Not this card, with another account or none, and rejects an unknown account', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    sqlite.prepare("UPDATE transactions SET category_id = (SELECT id FROM categories LIMIT 1) WHERE id = ?").run(t);
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect((await call('editor', 'POST', `/api/receipts/${r}/not-this-card`, { accountId: 999999 })).status).toBe(400);
    const moved = await call('editor', 'POST', `/api/receipts/${r}/not-this-card`, { accountId: janeVisa });
    expect(moved.status).toBe(200);
    expect(sqlite.prepare('SELECT account_id AS a, last_four AS d, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ a: janeVisa, d: '6650', how: 'picked' });
    expect(sqlite.prepare('SELECT account_id AS a FROM receipt_card_refusals').all()).toEqual([{ a: johnVisa }]);
    expect(sqlite.prepare('SELECT transaction_id AS t FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ t });
  });

  it('follows a corrected card number onto the match it taught', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 1');
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await call('editor', 'PATCH', `/api/receipts/${r}`, { cardLastFour: '6651' });
    expect(sqlite.prepare('SELECT last_four AS d, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ d: '6651', how: 'typed' });
  });
});

describe('when a charge or a setting changes', () => {
  it('leaves a waiting receipt unlinked when its charge arrives by import, even with an old switch row on, and never fails the import', async () => {
    const { commitImport } = await import('../src/services/importCommit.js');
    const category = (sqlite.prepare('SELECT id FROM categories LIMIT 1').get() as { id: number }).id;
    const r = receipt({ store: 'Sample Tacos', digits: null });
    const rows = [{ date: '2026-12-19', description: 'TST* SAMPLE TACOS', categoryId: category, amount: 25.7 }];
    expect(commitImport(sqlite, { accountId: johnVisa, transactions: rows })).toMatchObject({ ok: true, imported: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });

    // With matching broken, the import still commits.
    sqlite.exec('ALTER TABLE receipts RENAME TO receipts_away');
    try {
      const again = commitImport(sqlite, { accountId: johnVisa, transactions: [{ ...rows[0], date: '2026-12-20' }] });
      expect(again).toMatchObject({ ok: true, imported: 1 });
    } finally {
      sqlite.exec('ALTER TABLE receipts_away RENAME TO receipts');
    }
  });

  it('stops attaching by itself when automatic matching is switched off, refuses to switch it on, and leaves the charge to a person\'s pick', async () => {
    // Captain's direction (LEDG-69): every receipt waits for confirmation, so the setting can only be turned off.
    const { commitImport } = await import('../src/services/importCommit.js');
    const category = (sqlite.prepare('SELECT id FROM categories LIMIT 1').get() as { id: number }).id;
    const r = receipt({ digits: null });
    expect((await call('editor', 'PUT', '/api/receipts/settings', { matchAuto: false })).body.data).toEqual({ matchAuto: false });
    commitImport(sqlite, { accountId: johnVisa, transactions: [{ date: '2026-12-19', description: 'TST* SAMPLE TACOS', categoryId: category, amount: 25.7 }] });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    expect((await call('editor', 'GET', `/api/receipts/${r}/candidates`)).body.data).toHaveLength(1); // still offered to a person

    expect((await call('editor', 'PUT', '/api/receipts/settings', { matchAuto: true })).status).toBe(409);
    expect((await call('viewer', 'GET', '/api/receipts/settings')).body.data).toEqual({ matchAuto: false });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    const t = (sqlite.prepare('SELECT id FROM transactions ORDER BY id DESC LIMIT 1').get() as { id: number }).id;
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(200);
    expect(sqlite.prepare('SELECT matched_by AS by FROM receipt_matches').get()).toEqual({ by: 'manual' });
    expect((await call('editor', 'PUT', '/api/receipts/settings', { matchAuto: 'yes' })).status).toBe(400);
  });

  it('lists receipts by the group they belong in', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 1');
    const matched = receipt();
    await call('editor', 'POST', `/api/receipts/${matched}/match`, { transactionId: t });
    const reading = receipt({ readStatus: 'queued' });
    const unreadable = receipt({ readStatus: 'unreadable' });
    const stages = (await call('viewer', 'GET', '/api/receipts')).body.data as { id: number; stage: string; reason: string | null }[];
    expect(Object.fromEntries(stages.map((s) => [s.id, [s.stage, s.reason]]))).toEqual({
      [matched]: ['matched', null], [reading]: ['waiting', 'reading'], [unreadable]: ['needs', 'unreadable'],
    });
    expect(((await call('viewer', 'GET', '/api/receipts?stage=needs')).body.data as { id: number }[]).map((s) => s.id)).toEqual([unreadable]);
  });
});

describe('what the review of the first version found', () => {
  it('keeps a person\'s card correction through an unrelated save', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await call('editor', 'POST', `/api/receipts/${r}/not-this-card`, { accountId: janeVisa });
    const saved = await call('editor', 'PATCH', `/api/receipts/${r}`, { note: 'for the party' });
    expect(saved.body.data).toMatchObject({ match: { card: { accountId: janeVisa, accountName: "Jane's Visa", how: 'picked' } } });
    expect(sqlite.prepare('SELECT account_id AS a FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ a: janeVisa });
  });

  it('forgets what the old account learned when a linked charge is moved, and learns nothing for the new one', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect(sqlite.prepare('SELECT account_id AS a FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ a: johnVisa });
    expect((await call('editor', 'PUT', `/api/transactions/${t}`, { accountId: janeVisa })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ n: 0 }); // the pick was about the old account
  });

  it('lets the uploader delete a matched receipt without Edit transactions, taking the link and the number it taught', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    const viewerId = (sqlite.prepare("SELECT id FROM users WHERE username = 'viewer'").get() as { id: number }).id;
    const other = (await call('viewer', 'DELETE', `/api/receipts/${r}`)).status;
    expect(other).toBe(403); // not the uploader, no Delete transactions
    sqlite.prepare('UPDATE receipts SET uploaded_by = ? WHERE id = ?').run(viewerId, r);
    expect((await call('viewer', 'DELETE', `/api/receipts/${r}`)).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipts WHERE id = ?').get(r)).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transactions WHERE id = ?').get(t)).toEqual({ n: 1 });
  });

  it('shows an automatic match that sits on a charge with an open Review item as waiting for a look, so it can be undone', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note) VALUES (?, 'open', 'manual', 'Check this one')").run(t);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    const detail = await call('viewer', 'GET', `/api/receipts/${r}`);
    expect(detail.body.data).toMatchObject({ match: { matchedBy: 'auto', needsLook: true, reviewOpened: false } });
  });

  const categorized = (accountId: number, amount = 25.7): number => {
    const t = charge(accountId, '2026-12-19', amount, 'SAMPLE TACOS');
    sqlite.prepare('UPDATE transactions SET category_id = (SELECT id FROM categories LIMIT 1) WHERE id = ?').run(t);
    return t;
  };

  it('lists an automatic match for Review and counts it even after the charge\'s other Review item is resolved', async () => {
    const t = categorized(johnVisa);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note) VALUES (?, 'open', 'manual', 'Check this one')").run(t);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect((await call('editor', 'POST', '/api/reviews/resolve', { transactionId: t })).status).toBe(200);
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toMatchObject([{ receiptId: r, transactionId: t, storeName: 'Sample Tacos', reviewOpened: false }]);
    expect((await call('viewer', 'GET', '/api/reviews/count')).body.data).toMatchObject({ open: 0, receiptLooks: 1 });
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toEqual([]);
  });

  it('never closes a Review item a person flagged after the match opened its own', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect(sqlite.prepare('SELECT review_opened AS o FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ o: 1 });
    const flagged = await call('editor', 'POST', '/api/reviews/flag', { transactionId: t, note: 'is this the right category?' });
    expect(flagged.status).toBe(201);
    await call('editor', 'POST', `/api/receipts/${r}/confirm`, {});
    await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {});
    expect(sqlite.prepare('SELECT status, note, assignee_id IS NOT NULL AS assigned FROM transaction_reviews WHERE transaction_id = ?').get(t))
      .toEqual({ status: 'open', note: 'is this the right category?', assigned: 1 });
  });

  it('keeps "a card not in Ledger" in the detail, through Looks right', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: '6650' });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    await call('editor', 'POST', `/api/receipts/${r}/not-this-card`, { accountId: null });
    const confirmed = await call('editor', 'POST', `/api/receipts/${r}/confirm`, {});
    expect(confirmed.body.data).toMatchObject({ match: { card: { clue: 'new', accountId: null, accountName: null } } });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
  });

  it('never closes a Review item a person reopened and re-worded through the public Review update', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect((await call('editor', 'POST', '/api/reviews/resolve', { transactionId: t })).status).toBe(200);
    const viewerId = (sqlite.prepare("SELECT id FROM users WHERE username = 'viewer'").get() as { id: number }).id;
    const reopened = await call('editor', 'PATCH', `/api/reviews/${t}`, { status: 'open', note: 'Split with the roommate', assigneeId: viewerId });
    expect(reopened.status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT status, note, assignee_id AS a FROM transaction_reviews WHERE transaction_id = ?').get(t))
      .toEqual({ status: 'open', note: 'Split with the roommate', a: viewerId });
  });

  it('never closes a Review item a person reopened with the status alone, or re-flagged', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect((await call('editor', 'POST', '/api/reviews/resolve', { transactionId: t })).status).toBe(200);
    expect((await call('editor', 'PATCH', `/api/reviews/${t}`, { status: 'open' })).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'open' });
  });

  it('keeps a resolved household Review note when the charge is matched, and lists the match for a look', async () => {
    const t = categorized(johnVisa);
    sqlite.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note, flagged_by) VALUES (?, 'resolved', 'manual', 'Checked with the bank', 1)").run(t);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect(sqlite.prepare('SELECT status, note FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'resolved', note: 'Checked with the bank' });
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toMatchObject([{ receiptId: r, reviewOpened: false }]);
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT status, note FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'resolved', note: 'Checked with the bank' });
  });

  it('lets a person type the card payment of an unreadable slip with no total, which offers the exact charge and links nothing', async () => {
    // LEDG-41: a typed correction supplies the missing payment information; it needs the card amount, not an invented purchase total.
    charge(johnVisa, '2026-12-19', 80, 'SAMPLE TACOS');
    const paid = charge(johnVisa, '2026-12-19', 50, 'SAMPLE TACOS');
    const r = receipt({ total: null, digits: null, readStatus: 'unreadable', date: '2026-12-19' });
    const saved = await call('editor', 'PATCH', `/api/receipts/${r}`, { cardCharge: 50, cardLastFour: '6650' });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ readStatus: 'typed', total: null, cardCharge: 50 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ n: 0 });
    expect(((await call('editor', 'GET', `/api/receipts/${r}/candidates`)).body.data as { transactionId: number }[]).map((c) => c.transactionId)).toEqual([paid]);
  });

  it('does not turn typed digits into fresh typing, or lift a refusal, when the charge moves accounts or is saved', async () => {
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null });
    await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t });
    expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { cardLastFour: '6650' })).status).toBe(200);
    expect(sqlite.prepare('SELECT how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ how: 'typed' });
    sqlite.prepare("INSERT INTO receipt_card_refusals (account_id, last_four) VALUES (?, '6650')").run(janeVisa);
    expect((await call('editor', 'PUT', `/api/transactions/${t}`, { accountId: janeVisa })).status).toBe(200);
    expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { note: 'unrelated save' })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals WHERE account_id = ?').get(janeVisa)).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ n: 0 });
  });

  it('shows in the receipt detail and /looks only what the match still teaches, across a second receipt confirming the number', async () => {
    const t = categorized(johnVisa);
    const first = receipt({ digits: '6650', date: '2026-12-19' });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, first, t, { by: 'auto' }); // a link an earlier version made by itself
    const noted = { lastFour: '6650', accountId: johnVisa, accountName: "John's Visa" };
    expect((await call('viewer', 'GET', `/api/receipts/${first}`)).body.data).toMatchObject({ match: { clues: { noted } } });
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toMatchObject([{ receiptId: first, noted: { lastFour: '6650', accountName: "John's Visa" } }]);
    const t2 = charge(johnVisa, '2026-12-10', 8, 'POS 2');
    const second = receipt({ digits: '6650', date: '2026-12-10', total: 8 });
    await call('editor', 'POST', `/api/receipts/${second}/match`, { transactionId: t2 });
    expect((await call('viewer', 'GET', `/api/receipts/${first}`)).body.data).toMatchObject({ match: { clues: { noted: null } } });
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toMatchObject([{ receiptId: first, noted: null }]);
    expect(sqlite.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'open' });
  });

  it('shows no card comparison from guessed digits in the receipt detail, before or after a reread, while a genuine number keeps its own', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: '4416', date: '2026-12-19' });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    const { resetReading } = await import('../src/services/receipts.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // an earlier version judged the number against the charge's account: a match
    expect(JSON.parse((sqlite.prepare('SELECT clues_json AS c FROM receipt_matches WHERE receipt_id = ?').get(r) as { c: string }).c)).toMatchObject({ card: 'match' });
    sqlite.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'ai')").run(r); // the number turns out to be only the AI's guess
    const detail = async () => (await call('viewer', 'GET', `/api/receipts/${r}`)).body.data as { match: { card: { clue: string }; clues: { card: string; noted: unknown; amount: string } } };
    const guessed = await detail();
    expect(guessed.match.card.clue).toBe('unknown');
    expect(guessed.match.clues).toMatchObject({ card: 'unknown', noted: null, amount: 'match' });
    expect((await call('viewer', 'GET', '/api/receipts/looks')).body.data).toMatchObject([{ receiptId: r, noted: null }]);

    resetReading(sqlite, r);
    sqlite.prepare("UPDATE receipts SET card_last_four = '6650' WHERE id = ?").run(r); // the reread's built-in reader finds another number
    const reread = await detail();
    expect(reread.match.card.clue).toBe('new');
    expect(reread.match.clues.card).toBe('new');

    sqlite.prepare("UPDATE receipts SET card_last_four = '4416' WHERE id = ?").run(r); // a genuine number for the charge's account
    const genuine = await detail();
    expect(genuine.match.card.clue).toBe('match');
    expect(genuine.match.clues.card).toBe('match');
  });

  it('keeps a picked receipt\'s Visa through a note-only save while its reread waits, and the card book counts nothing until the number returns', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: '6650', date: '2026-12-19' });
    sqlite.prepare("UPDATE receipts SET card_brand = 'VISA' WHERE id = ?").run(r);
    sqlite.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(r);
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: t })).status).toBe(200);
    const { resetReading } = await import('../src/services/receipts.js');
    const { loadCardBook, cardClue } = await import('../src/services/receiptCards.js');
    resetReading(sqlite, r);
    expect((await call('editor', 'PATCH', `/api/receipts/${r}`, { note: 'for the party' })).status).toBe(200);
    expect(sqlite.prepare('SELECT note FROM receipts WHERE id = ?').get(r)).toEqual({ note: 'for the party' });
    expect(cardClue(loadCardBook(sqlite), '6650', johnVisa)).toBe('new');
    const { refreshEvidence } = await import('../src/services/receiptMatch.js');
    sqlite.prepare("UPDATE receipts SET card_last_four = '6650', card_brand = 'MASTERCARD' WHERE id = ?").run(r);
    refreshEvidence(sqlite, r);
    expect(sqlite.prepare('SELECT brand, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ brand: 'VISA', how: 'picked' });
  });

  it('keeps a person\'s flag after the account that made it is gone, because the flag ended the receipt\'s ownership', async () => {
    const t = categorized(johnVisa);
    const r = receipt({ digits: null });
    const { attachReceipt } = await import('../src/services/receiptMatch.js');
    attachReceipt(sqlite, r, t, { by: 'auto' }); // a link an earlier version made by itself
    expect((await call('editor', 'POST', '/api/reviews/flag', { transactionId: t, note: 'wrong category?' })).status).toBe(201);
    sqlite.prepare('UPDATE transaction_reviews SET flagged_by = NULL WHERE transaction_id = ?').run(t); // what deleting the flagging user leaves
    expect((await call('editor', 'POST', `/api/receipts/${r}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT status, note FROM transaction_reviews WHERE transaction_id = ?').get(t)).toEqual({ status: 'open', note: 'wrong category?' });
  });
});


describe('the two decision examples and a normal receipt, through the real reader', () => {
  // Captain's direction: require confirmation for every receipt. Each slip's text is fixed OCR output handed to the real parser and reader; the AI model is a scripted stand-in that returns the digits and items set in each test.
  let visa1111 = 0;
  let visa2222 = 0;
  let pictures = 0;
  beforeAll(() => {
    const addAccount = sqlite.prepare("INSERT INTO accounts (name, last_four, type, classification, owner) VALUES (?, ?, 'credit', 'liability', 'Sample')");
    visa1111 = Number(addAccount.run('Sample Visa 1111', '1111').lastInsertRowid);
    visa2222 = Number(addAccount.run('Other Visa 2222', '2222').lastInsertRowid);
  });
  beforeEach(() => { model.read = null; });

  async function readSlip(lines: string[]): Promise<number> {
    const { prepareFile, writeReceiptFile } = await import('../src/services/receiptStorage.js');
    const { readReceipt } = await import('../src/services/receiptReader.js');
    const bytes = await sharp(path.join(__dirname, 'fixtures/receipts/target-clean.png')).extend({ top: 100 + pictures++, background: '#ffffff' }).png().toBuffer();
    const prepared = await prepareFile(bytes);
    writeReceiptFile(prepared);
    const id = Number(sqlite.prepare('INSERT INTO receipts (uploaded_by) VALUES (NULL)').run().lastInsertRowid);
    sqlite.prepare('INSERT INTO receipt_files (receipt_id, page, sha256, kind, bytes, has_preview) VALUES (?, 0, ?, ?, ?, ?)')
      .run(id, prepared.sha256, prepared.kind, prepared.stored.length, prepared.preview ? 1 : 0);
    await readReceipt(sqlite, id, { ocr: async () => ['SAMPLE TACOS', '12/19/2026', ...lines].join('\n') });
    return id;
  }
  const items = (id: number) => sqlite.prepare('SELECT position, description, amount, source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(id);
  const stage = async (id: number) => (await call('viewer', 'GET', `/api/receipts/${id}`)).body.data as { stage: string; reason: string | null };
  const offered = async (id: number) => ((await call('viewer', 'GET', `/api/receipts/${id}/candidates`)).body.data as { transactionId: number; card: string; store: boolean }[]);
  const nothingSaved = (id: number) => {
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_reviews').get()).toEqual({ n: 0 });
    expect(id).toBeGreaterThan(0);
  };
  async function pickAndUndo(id: number, txn: number): Promise<void> {
    sqlite.prepare("UPDATE transactions SET category_id = (SELECT id FROM categories LIMIT 1), note = 'by hand' WHERE id = ?").run(txn);
    const before = { items: items(id), txn: sqlite.prepare('SELECT category_id, note FROM transactions WHERE id = ?').get(txn) };
    expect((await call('editor', 'POST', `/api/receipts/${id}/match`, { transactionId: txn })).status).toBe(200);
    expect((await call('editor', 'POST', `/api/receipts/${id}/unmatch`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_matches').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(items(id)).toEqual(before.items);
    expect(sqlite.prepare('SELECT category_id, note FROM transactions WHERE id = ?').get(txn)).toEqual(before.txn);
  }

  it('reads an $84 receipt with a $54 Visa 1111 payment and a $30 CARD ENDING 1111 payment: it waits for a pick, learns nothing, and the true charge can be picked and undone', async () => {
    const paid = charge(visa1111, '2026-12-19', 84, 'SAMPLE TACOS');
    const rival = charge(visa1111, '2026-12-19', 30, 'SAMPLE TACOS');
    const r = await readSlip(['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 54.00', 'CARD ENDING 1111 30.00']);
    expect(items(r)).toEqual([{ position: 0, description: 'TACO', amount: 84, source: 'builtin' }]);
    expect(await stage(r)).toMatchObject({ stage: 'needs', reason: 'split_tender' });
    nothingSaved(r);
    expect((await offered(r)).map((c) => c.transactionId)).toEqual([paid]);
    expect(rival).toBeGreaterThan(0);
    await pickAndUndo(r, paid);
  });

  it('reads an $84 recognized Visa whose digits only the AI supplied (2222) beside the true 1111 charge and a wrong 2222 charge: both are offered without conflict and nothing is learned', async () => {
    const right = charge(visa1111, '2026-12-19', 84, 'SAMPLE TACOS');
    const wrong = charge(visa2222, '2026-12-19', 84, 'SAMPLE TACOS');
    model.read = { cardLastFour: '2222', items: [{ description: 'TACO', quantity: null, amount: 84, taxed: null }] };
    const r = await readSlip(['TOTAL 84.00', 'VISA 84.00']);
    expect(sqlite.prepare("SELECT card_last_four AS d FROM receipts WHERE id = ?").get(r)).toEqual({ d: '2222' });
    expect(sqlite.prepare("SELECT source FROM receipt_fields WHERE receipt_id = ? AND name = 'cardLastFour'").get(r)).toEqual({ source: 'ai' });
    expect(items(r)).toEqual([{ position: 0, description: 'TACO', amount: 84, source: 'ai' }]);
    expect(await stage(r)).toMatchObject({ stage: 'needs', reason: 'pick' });
    const found = await offered(r);
    expect(found.map((c) => c.transactionId).sort()).toEqual([right, wrong].sort());
    expect(found.every((c) => c.card === 'unknown')).toBe(true);
    nothingSaved(r);
    await pickAndUndo(r, right);
  });

  it('reads the same AI-only receipt with just the real charge present: one suggestion, still no card learned from the guess', async () => {
    const right = charge(visa1111, '2026-12-19', 84, 'SAMPLE TACOS');
    model.read = { cardLastFour: '2222', items: [{ description: 'TACO', quantity: null, amount: 84, taxed: null }] };
    const r = await readSlip(['TOTAL 84.00', 'VISA 84.00']);
    expect(sqlite.prepare("SELECT source FROM receipt_fields WHERE receipt_id = ? AND name = 'cardLastFour'").get(r)).toEqual({ source: 'ai' });
    expect(await stage(r)).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(await offered(r)).toMatchObject([{ transactionId: right, card: 'unknown', store: true }]);
    nothingSaved(r);
    expect((await call('editor', 'POST', `/api/receipts/${r}/match`, { transactionId: right })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 0 });
    expect((await call('editor', 'POST', `/api/receipts/${r}/confirm`, {})).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    // The refusal names the guessed number as no number at all, so nothing is refused or taught.
    expect((await call('editor', 'POST', `/api/receipts/${r}/not-this-card`, { accountId: visa2222 })).status).toBe(404);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT transaction_id AS t FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ t: right });
  });

  it('reads the control with built-in digits 1111: the card matches the true charge only and conflicts with the 2222 one', async () => {
    const right = charge(visa1111, '2026-12-19', 84, 'SAMPLE TACOS');
    const wrong = charge(visa2222, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = await readSlip(['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
    const found = await offered(r);
    expect(found.find((c) => c.transactionId === right)).toMatchObject({ card: 'match', store: true });
    expect(found.find((c) => c.transactionId === wrong)).toMatchObject({ card: 'conflict' });
    nothingSaved(r);
  });

  it('reads a normal single-payment receipt: it waits for a pick with its charge listed, then a pick and Undo leave its items alone', async () => {
    const right = charge(visa1111, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = await readSlip(['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
    expect(await stage(r)).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(await offered(r)).toMatchObject([{ transactionId: right, card: 'match' }]);
    nothingSaved(r);
    await pickAndUndo(r, right);
  });
});
