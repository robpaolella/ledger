import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Refund pairing rule, tested against the cases of the refund-pairing research
// (F1-F14 refunds, N1-N5 credits that are not refunds of anything in Ledger).
// Purchases and credits are loaded the way an import loads them: the merchant
// comes from the same cleanup, so "BLUE FERN NURSERY RETURN" and
// "SQ *BLUE FERN NURSERY" meet only if the real rule bridges them.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-refund-pairing-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');

let sqlite: Database.Database;
let svc: typeof import('../src/services/refundPairing.js');
const accts: Record<string, number> = {};
const cats: Record<string, number> = {};
const ids = new Map<string, number>();
const keyOf = (id: number | undefined) => [...ids].find(([, v]) => v === id)?.[0] ?? null;

interface P { key: string; date: string; acct: string; text: string; amount: number; cat?: string; splits?: [string, number][]; order?: string }
interface R { key: string; date: string; acct: string; text: string; amount: number; order?: string }

const PURCHASES: P[] = [
  { key: 'bb', date: '2026-11-02', acct: 'visa', text: 'BEST BUY 00012 SAN DIEGO CA', amount: 129.99, cat: 'Appliances' },
  { key: 'bf', date: '2026-10-14', acct: 'amex', text: 'SQ *BLUE FERN NURSERY', amount: 64.0, cat: 'Improvements' },
  { key: 'az', date: '2026-12-02', acct: 'mc', text: 'AMZN Mktp US*2K4LS1QQ0', amount: 45.2, cat: 'Supplies' },
  { key: 'az2', date: '2026-11-20', acct: 'mc', text: 'AMZN Mktp US*8JJ2KD4Q1', amount: 71.0, cat: 'Hobby' },
  { key: 'et', date: '2026-11-05', acct: 'visa', text: 'PAYPAL *ETSYSELLERX', amount: 38.0, cat: 'Birthdays' },
  { key: 'nf10', date: '2026-10-05', acct: 'visa', text: 'NETFLIX.COM', amount: 15.49, cat: 'Streaming' },
  { key: 'nf11', date: '2026-11-05', acct: 'visa', text: 'NETFLIX.COM', amount: 15.49, cat: 'Streaming' },
  { key: 'nf12', date: '2026-12-05', acct: 'visa', text: 'NETFLIX.COM', amount: 15.49, cat: 'Streaming' },
  { key: 'tg1', date: '2026-11-20', acct: 'amex', text: 'TARGET T-1234 SAN DIEGO CA', amount: 86.4, splits: [['Gifts', 30.4], ['Household', 56.0]] },
  { key: 'tg2', date: '2026-11-27', acct: 'amex', text: 'TARGET T-1234 SAN DIEGO CA', amount: 112.15, cat: 'Holidays' },
  { key: 'tg3', date: '2026-11-10', acct: 'amex', text: 'TARGET T-1234 SAN DIEGO CA', amount: 40.0, cat: 'Household' },
  { key: 'tg4', date: '2026-11-03', acct: 'amex', text: 'TARGET T-1234 SAN DIEGO CA', amount: 52.0, cat: 'Household' },
  { key: 'tg5', date: '2026-10-28', acct: 'amex', text: 'TARGET T-1234 SAN DIEGO CA', amount: 33.0, cat: 'Household' },
  { key: 'rei', date: '2026-10-03', acct: 'mc', text: 'REI #123 SAN DIEGO', amount: 240.0, cat: 'Hobby' },
  { key: 'zp', date: '2026-09-10', acct: 'visa', text: 'ZAPPOS.COM', amount: 180.0, cat: 'Clothes' },
  { key: 'cc', date: '2026-11-14', acct: 'visa', text: 'COSTCO WHSE #0482', amount: 212.37, splits: [['Furnishings', 142.37], ['Appliances', 70.0]] },
  { key: 'dl', date: '2026-11-28', acct: 'amex', text: 'DELTA AIR 0062345', amount: 412.8, cat: 'Airfare' },
  { key: 'hd', date: '2026-10-22', acct: 'visa2', text: 'THE HOME DEPOT #4410', amount: 89.0, cat: 'Improvements' },
  { key: 'cv1', date: '2026-11-03', acct: 'mc', text: 'CVS/PHARMACY #0811', amount: 23.47, cat: 'Pharmacy' },
  { key: 'cv2', date: '2026-11-12', acct: 'mc', text: 'CVS/PHARMACY #0811', amount: 23.47, cat: 'Personal Supplies' },
  { key: 'lf', date: '2026-10-25', acct: 'mc', text: 'LATE FEE', amount: 29.0, cat: 'Other' },
  { key: 'ap1', date: '2026-10-08', acct: 'visa', text: 'AMZN Mktp US*7Y2PL0', amount: 61.48, cat: 'Pets', order: '113-5550001-0000001' },
  { key: 'ap2', date: '2026-10-12', acct: 'visa', text: 'AMZN Mktp US*9QX1M3', amount: 34.1, cat: 'Personal Supplies', order: '113-5550002-0000002' },
  { key: 'hg', date: '2026-11-28', acct: 'checking', text: 'TST* HARBOR GRILL', amount: 85.0, cat: 'Dining' },
  { key: 'bb2', date: '2026-12-01', acct: 'visa', text: 'BEST BUY 00012 SAN DIEGO CA', amount: 49.99, cat: 'Electronics' },
];

const REFUNDS: R[] = [
  { key: 'r1', date: '2026-11-09', acct: 'visa', text: 'BEST BUY 00012 REFUND', amount: -129.99 },
  { key: 'r2', date: '2026-10-20', acct: 'amex', text: 'BLUE FERN NURSERY RETURN', amount: -64.0 },
  { key: 'r3', date: '2026-12-10', acct: 'mc', text: 'AMZN MKTP US AMZN.COM/BILL WA', amount: -45.2 },
  { key: 'r4', date: '2026-11-15', acct: 'visa', text: 'ETSY, INC. REFUND', amount: -38.0 },
  { key: 'r5', date: '2026-12-08', acct: 'visa', text: 'NETFLIX.COM', amount: -15.49 },
  { key: 'r6', date: '2026-12-04', acct: 'amex', text: 'TARGET T-1234 RETURN', amount: -24.99 },
  { key: 'r7', date: '2026-10-18', acct: 'mc', text: 'REI #123 SAN DIEGO', amount: -89.95 },
  { key: 'r8a', date: '2026-09-18', acct: 'visa', text: 'ZAPPOS.COM', amount: -60.0 },
  { key: 'r8b', date: '2026-09-25', acct: 'visa', text: 'ZAPPOS.COM', amount: -60.0 },
  { key: 'r8c', date: '2026-10-02', acct: 'visa', text: 'ZAPPOS.COM', amount: -60.0 },
  { key: 'r9', date: '2026-11-21', acct: 'visa', text: 'COSTCO WHSE #0482', amount: -70.0 },
  { key: 'r10', date: '2026-12-04', acct: 'amex', text: 'DELTA AIR 0062399', amount: -412.8 },
  { key: 'r11', date: '2026-10-30', acct: 'checking', text: 'THE HOME DEPOT #4410', amount: -89.0 },
  { key: 'r12', date: '2026-11-16', acct: 'mc', text: 'CVS/PHARMACY #0811', amount: -23.47 },
  { key: 'r13', date: '2026-10-28', acct: 'mc', text: 'LATE FEE REVERSAL', amount: -29.0 },
  { key: 'r14', date: '2026-10-21', acct: 'visa', text: 'AMZN Mktp US*RF8821', amount: -30.74, order: '113-5550001-0000001' },
  { key: 'n1', date: '2026-11-25', acct: 'visa', text: 'PAYMENT THANK YOU', amount: -500.0 },
  { key: 'n2', date: '2026-12-01', acct: 'amex', text: 'CASH BACK REWARD', amount: -25.0 },
  { key: 'n3', date: '2026-11-30', acct: 'checking', text: 'ZELLE FROM JAMIE R', amount: -42.5 },
  { key: 'n4', date: '2026-12-05', acct: 'visa', text: 'WALGREENS #3321', amount: -49.99 },
  { key: 'n5', date: '2026-12-03', acct: 'checking', text: 'VENMO CASHOUT', amount: -22.25 },
];

const category = (name: string): number => cats[name] ?? (cats[name] = Number(sqlite.prepare(
  "INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Refund Test', ?, ?, 'expense')",
).run(name, `Refund Test: ${name}`).lastInsertRowid));

function insert(t: P | R, categoryName: string | null, splits?: [string, number][]): number {
  const { resolveMerchantId } = require_merchants();
  const id = Number(sqlite.prepare(`
    INSERT INTO transactions (account_id, date, description, bank_description, category_id, merchant_id, amount, needs_review)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(accts[t.acct], t.date, t.text, t.text, categoryName ? category(categoryName) : null, resolveMerchantId(t.text, sqlite), t.amount).lastInsertRowid);
  for (const [c, a] of splits ?? []) sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount) VALUES (?, ?, ?)').run(id, category(c), a);
  ids.set(t.key, id);
  return id;
}
let merchants: typeof import('../src/db/merchants.js');
const require_merchants = () => merchants;

const categoryOf = (key: string) => (sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(ids.get(key)) as { category_id: number | null }).category_id;
const verdict = (key: string) => {
  const v = svc.assessCredit(sqlite, ids.get(key)!)!;
  return { tier: v.tier, pick: keyOf(v.pick?.id), candidates: v.candidates.map((c) => keyOf(c.id)) };
};

beforeAll(async () => {
  ({ sqlite } = await import('../src/db/index.js'));
  (await import('../src/db/migrate.js')).runMigrations(sqlite);
  merchants = await import('../src/db/merchants.js');
  svc = await import('../src/services/refundPairing.js');

  const acct = (name: string, type: string, classification: string, last: string) =>
    Number(sqlite.prepare('INSERT INTO accounts (name, type, classification, owner, last_four) VALUES (?, ?, ?, ?, ?)').run(name, type, classification, 'owner', last).lastInsertRowid);
  accts.checking = acct('Test Checking', 'checking', 'liquid', '1111');
  accts.visa = acct('Test Visa', 'credit', 'liability', '2222');
  accts.visa2 = acct('Test Visa Two', 'credit', 'liability', '3333');
  accts.amex = acct('Test Amex', 'credit', 'liability', '4444');
  accts.mc = acct('Test Mastercard', 'credit', 'liability', '5555');

  for (const p of PURCHASES) insert(p, p.splits ? null : p.cat!, p.splits);
  for (const r of REFUNDS) insert(r, null);

  // Amazon order data: the purchase's order match, and the refund charge the credit rides on.
  for (const [num, date] of [['113-5550001-0000001', '2026-10-08'], ['113-5550002-0000002', '2026-10-12']]) {
    sqlite.prepare("INSERT INTO amazon_orders (order_number, order_date, total, raw_json, scraped_at) VALUES (?, ?, 0, '{}', '2026-12-01')").run(num, date);
  }
  for (const p of PURCHASES.filter((x) => x.order)) {
    sqlite.prepare('INSERT INTO amazon_matches (transaction_id, order_number, amount) VALUES (?, ?, ?)').run(ids.get(p.key), p.order, p.amount);
  }
  sqlite.prepare("INSERT INTO amazon_charges (charge_date, amount, order_number, is_refund) VALUES ('2026-10-21', -30.74, '113-5550001-0000001', 1)").run();
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the pairing rule on the research cases', () => {
  // [case, refund, tier, purchase it points at (null: none), purchases offered, in order]
  const cases: [string, string, string, string | null][] = [
    ['F1 Best Buy return, same card', 'r1', 'auto', 'bb'],
    ['F2 refund says RETURN', 'r2', 'auto', 'bf'],
    ['F3 Amazon, one same-amount charge but a larger one in another category', 'r3', 'suggest', 'az'],
    ['F4 Etsy refund of a PayPal purchase', 'r4', 'none', null],
    ['F5 Netflix, three equal charges, nearest first', 'r5', 'suggest', 'nf12'],
    ['F6 Target gift returned, many Target trips', 'r6', 'many', 'tg2'],
    ['F7 REI, one item of an order', 'r7', 'suggest', 'rei'],
    ['F8a Zappos, first of two returns', 'r8a', 'suggest', 'zp'],
    ['F9 Costco appliance from a split trip', 'r9', 'suggest', 'cc'],
    ['F10 Delta cancelled across a month end', 'r10', 'auto', 'dl'],
    ['F11 Home Depot refund landed on checking', 'r11', 'suggest', 'hd'],
    ['F12 CVS, two equal charges, nearest first', 'r12', 'suggest', 'cv2'],
    ['F13 late fee reversed', 'r13', 'auto', 'lf'],
    ['F14 Amazon order number agrees', 'r14', 'order', 'ap1'],
    ['N1 card payment arriving on the card', 'n1', 'excluded', null],
    ['N2 cash-back reward', 'n2', 'none', null],
    ['N3 friend pays back half a dinner (Zelle)', 'n3', 'excluded', null],
    ['N4 Walgreens credit, same amount as a Best Buy charge', 'n4', 'none', null],
    ['N5 Venmo money received', 'n5', 'excluded', null],
  ];
  for (const [name, refund, tier, pick] of cases) {
    it(name, () => {
      expect(verdict(refund)).toMatchObject({ tier, pick });
    });
  }

  it('offers at most three candidates for a question, nearest first, and the rest through search', () => {
    expect(verdict('r5').candidates).toEqual(['nf12', 'nf11', 'nf10']);
  });

  it('never pairs on its own when the credit could hold two readings in different categories', () => {
    for (const r of ['r3', 'r5', 'r12']) expect(['auto', 'order']).not.toContain(verdict(r).tier);
  });
});

describe('pairing a credit', () => {
  it('copies the purchase category, keeps both rows in their own month and amount, and Unlink restores it', () => {
    const before = sqlite.prepare('SELECT date, amount FROM transactions WHERE id IN (?, ?)').all(ids.get('bb'), ids.get('r1'));
    const own = categoryOf('r1');
    const res = svc.linkRefund(sqlite, { creditId: ids.get('r1')!, purchaseId: ids.get('bb')!, by: 'auto' });
    expect(res).toEqual({ ok: true, categoryId: cats.Appliances, copied: true });
    expect(categoryOf('r1')).toBe(cats.Appliances);
    expect(sqlite.prepare('SELECT date, amount FROM transactions WHERE id IN (?, ?)').all(ids.get('bb'), ids.get('r1'))).toEqual(before);

    expect(svc.unlinkRefund(sqlite, { creditId: ids.get('r1')! })).toMatchObject({ purchaseId: ids.get('bb') });
    expect(categoryOf('r1')).toBe(own);
    expect(sqlite.prepare("SELECT status FROM refund_links WHERE refund_transaction_id = ?").get(ids.get('r1'))).toEqual({ status: 'declined' });
  });

  it('never suggests a purchase again once the pair was unlinked', () => {
    expect(verdict('r1').candidates).not.toContain('bb');
    expect(verdict('r1').tier).toBe('none');
  });

  it('takes the equal split part category for a part refund (Costco gets Appliances)', () => {
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r9')!, purchaseId: ids.get('cc')!, by: 'manual' })).toMatchObject({ ok: true, categoryId: cats.Appliances });
    expect(categoryOf('r9')).toBe(cats.Appliances);
  });

  it('keeps the credit category when no split part equals its amount', () => {
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r6')!, purchaseId: ids.get('tg1')!, by: 'manual' })).toMatchObject({ ok: true, copied: false });
    expect(categoryOf('r6')).toBeNull();
  });

  it('allows many refunds per purchase up to its amount, then refuses the next', () => {
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r8a')!, purchaseId: ids.get('zp')!, by: 'manual' }).ok).toBe(true);
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r8b')!, purchaseId: ids.get('zp')!, by: 'manual' }).ok).toBe(true);
    // 180 - 120 = 60 left: the third return fits exactly.
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r8c')!, purchaseId: ids.get('zp')!, by: 'manual' }).ok).toBe(true);
    const extra = insert({ key: 'r8d', date: '2026-10-05', acct: 'visa', text: 'ZAPPOS.COM', amount: -1 }, null);
    expect(svc.linkRefund(sqlite, { creditId: extra, purchaseId: ids.get('zp')!, by: 'manual' })).toEqual({ ok: false, error: 'too-large' });
  });

  it('refuses to pair a refund dated before its purchase, a purchase as a refund and a transfer leg', () => {
    expect(svc.linkRefund(sqlite, { creditId: ids.get('r13')!, purchaseId: ids.get('dl')!, by: 'manual' })).toEqual({ ok: false, error: 'before-purchase' });
    expect(svc.linkRefund(sqlite, { creditId: ids.get('bb2')!, purchaseId: ids.get('bb')!, by: 'manual' })).toEqual({ ok: false, error: 'not-a-credit' });
    // A credit that is one leg of a linked transfer is not a refund.
    const out = insert({ key: 'xfOut', date: '2026-12-02', acct: 'checking', text: 'TRANSFER TO VISA', amount: 25 }, null);
    const inn = insert({ key: 'xfIn', date: '2026-12-02', acct: 'visa', text: 'TRANSFER FROM CHECKING', amount: -25 }, null);
    sqlite.prepare("INSERT INTO transfer_links (from_transaction_id, to_transaction_id, amount, linked_by, status) VALUES (?, ?, 25, 'manual', 'linked')").run(out, inn);
    expect(svc.linkRefund(sqlite, { creditId: inn, purchaseId: ids.get('bb2')!, by: 'manual' })).toEqual({ ok: false, error: 'transfer' });
  });

  it('moves a credit to another purchase and remembers the category it had before the first pair', () => {
    const own = categoryOf('r12');
    svc.linkRefund(sqlite, { creditId: ids.get('r12')!, purchaseId: ids.get('cv1')!, by: 'manual' });
    expect(categoryOf('r12')).toBe(cats.Pharmacy);
    svc.linkRefund(sqlite, { creditId: ids.get('r12')!, purchaseId: ids.get('cv2')!, by: 'manual' });
    expect(categoryOf('r12')).toBe(cats['Personal Supplies']);
    svc.unlinkRefund(sqlite, { creditId: ids.get('r12')! });
    expect(categoryOf('r12')).toBe(own);
  });

  it('"None of these" stops Ledger asking about that credit', () => {
    svc.dismissCredit(sqlite, ids.get('r7')!, null);
    expect(svc.pairNewCredits(sqlite, [ids.get('r7')!])).toEqual({ paired: 0, asked: 0 });
  });
});

describe('new credits from a sync or import', () => {
  it('pairs the sure ones, asks the unsure ones as Review items, and leaves the rest', () => {
    const sure = ids.get('r2')!;
    const unsure = ids.get('r5')!;
    const unrelated = ids.get('n4')!;
    expect(svc.pairNewCredits(sqlite, [sure, unsure, unrelated])).toEqual({ paired: 1, asked: 1 });
    expect(categoryOf('r2')).toBe(cats.Improvements);
    expect(sqlite.prepare('SELECT reason, status FROM transaction_reviews WHERE transaction_id = ?').get(unsure)).toEqual({ reason: 'possible_refund', status: 'open' });
    expect(sqlite.prepare('SELECT note FROM transaction_reviews WHERE transaction_id = ?').get(unsure)).toEqual({ note: '3 Netflix charges have this amount' });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM transaction_reviews WHERE transaction_id = ?').get(unrelated)).toEqual({ n: 0 });
    // Repeating the scan adds nothing.
    expect(svc.pairNewCredits(sqlite, [sure, unsure, unrelated])).toEqual({ paired: 0, asked: 0 });
  });

  it('pairing the question answers it and closes the Review item', () => {
    svc.linkRefund(sqlite, { creditId: ids.get('r5')!, purchaseId: ids.get('nf12')!, by: 'manual' });
    expect(sqlite.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(ids.get('r5'))).toEqual({ status: 'resolved' });
    expect(sqlite.prepare('SELECT needs_review FROM transactions WHERE id = ?').get(ids.get('r5'))).toEqual({ needs_review: 0 });
  });

  it('turns the sure cases into questions when automatic pairing is off', () => {
    svc.setAutoPair(sqlite, false);
    try {
      const id = ids.get('r10')!;
      expect(svc.pairNewCredits(sqlite, [id])).toEqual({ paired: 0, asked: 1 });
      expect(categoryOf('r10')).toBeNull();
      expect(sqlite.prepare('SELECT reason FROM transaction_reviews WHERE transaction_id = ?').get(id)).toEqual({ reason: 'possible_refund' });
    } finally {
      svc.setAutoPair(sqlite, true);
    }
    expect(svc.autoPairEnabled(sqlite)).toBe(true);
  });

  it('pairs a matching Amazon order by itself even beside another Amazon charge', () => {
    expect(svc.pairNewCredits(sqlite, [ids.get('r14')!])).toEqual({ paired: 1, asked: 0 });
    expect(categoryOf('r14')).toBe(cats.Pets);
  });
});

describe('the refund links migration', () => {
  it('on a database from before the feature, adds the table once and leaves every existing row alone', async () => {
    const Database = (await import('better-sqlite3')).default;
    const old = new Database(':memory:');
    old.exec(`
      CREATE TABLE categories (id INTEGER PRIMARY KEY, display_name TEXT);
      CREATE TABLE transactions (id INTEGER PRIMARY KEY, date TEXT, amount REAL, category_id INTEGER REFERENCES categories(id));
      INSERT INTO categories VALUES (1, 'Food');
      INSERT INTO transactions VALUES (1, '2026-01-02', 12.5, 1), (2, '2026-01-03', -12.5, NULL);
    `);
    const rows = () => old.prepare('SELECT * FROM transactions ORDER BY id').all();
    const before = rows();
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'refund_links'").get()).toBeUndefined();
    const { migrateRefundLinks } = await import('../src/db/migrate-refund-links.js');
    migrateRefundLinks(old);
    migrateRefundLinks(old);
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'refund_links'").get()).toEqual({ name: 'refund_links' });
    expect(old.prepare('SELECT COUNT(*) AS n FROM refund_links').get()).toEqual({ n: 0 });
    expect(rows()).toEqual(before);
    old.close();
  });

  it('only adds: running the chain again leaves every transaction and link as it was', async () => {
    const snapshot = () => ({
      txns: sqlite.prepare('SELECT id, date, amount, category_id FROM transactions ORDER BY id').all(),
      links: sqlite.prepare('SELECT * FROM refund_links ORDER BY id').all(),
    });
    const before = snapshot();
    (await import('../src/db/migrate.js')).runMigrations(sqlite);
    expect(snapshot()).toEqual(before);
    expect(before.links.length).toBeGreaterThan(0);
  });
});
