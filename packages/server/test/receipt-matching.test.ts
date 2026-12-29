import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';

const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', () => ({ get sqlite() { return handle.current; } }));

import {
  attachReceipt, confirmReceiptMatch, MATCH_AUTO_KEY, rejectCardLink, runReceiptMatching, stageOf, stripWalletPrefix, storesAgree,
  suggestionsFor, unmatchReceipt, linkedCardClue, refreshEvidence,
} from '../src/services/receiptMatch.js';
import { cardClue, loadCardBook, recordEvidence } from '../src/services/receiptCards.js';
import { setConfig } from '../src/services/appConfig.js';

// Intent (LEDG-41 receipt-matching, amended by LEDG-49 "Wallet receipts can match with no setup by
// learning each phone's number"): a receipt attaches to a posted charge by itself only when amount
// and date agree plus the card or the store, nothing contradicts and nothing is as good; phone-wallet
// numbers are learned from matches and forgotten when the match is undone. All names, stores and
// numbers below are made up.

const TODAY = '2026-12-20';
let db: Database.Database;

function fixture(): Database.Database {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, last_four TEXT, is_active INTEGER DEFAULT 1);
    CREATE TABLE account_owners (account_id INTEGER REFERENCES accounts(id), user_id INTEGER REFERENCES users(id));
    CREATE TABLE categories (id INTEGER PRIMARY KEY, display_name TEXT);
    CREATE TABLE merchants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL REFERENCES accounts(id),
      date TEXT NOT NULL, description TEXT NOT NULL, bank_description TEXT, note TEXT,
      category_id INTEGER REFERENCES categories(id), merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL, categorize_confidence REAL, needs_review INTEGER DEFAULT 0, categorize_source TEXT
    );
    CREATE TABLE transaction_splits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id), amount REAL NOT NULL,
      merchant_id INTEGER REFERENCES merchants(id), note TEXT
    );
    CREATE TABLE transaction_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'open', reason TEXT NOT NULL, assignee_id INTEGER REFERENCES users(id),
      note TEXT, flagged_by INTEGER, resolved_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP, resolved_at TEXT
    );
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info', title TEXT NOT NULL, body TEXT, action_label TEXT, action_target TEXT,
      dedupe_key TEXT, is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, dedupe_key)
    );
    CREATE TABLE transfer_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT, from_transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      to_transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'linked'
    );
    CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO users (id, username, role) VALUES (1, 'sample-owner', 'owner');
    INSERT INTO categories (id, display_name) VALUES (1, 'Groceries'), (2, 'Personal Supplies');
  `);
  migrateReceipts(d);
  migrateReceiptMatching(d);
  return d;
}

let nextAccount = 1;
function account(name: string, lastFour: string | null = null): number {
  const id = nextAccount++;
  db.prepare('INSERT INTO accounts (id, name, last_four) VALUES (?, ?, ?)').run(id, name, lastFour);
  db.prepare('INSERT INTO account_owners VALUES (?, 1)').run(id);
  return id;
}

function charge(accountId: number, date: string, amount: number, text: string): number {
  return Number(db.prepare('INSERT INTO transactions (account_id, date, description, bank_description, amount) VALUES (?, ?, ?, ?, ?)')
    .run(accountId, date, text, text, amount).lastInsertRowid);
}

interface ReceiptInput { store?: string | null; date?: string; total?: number; cardCharge?: number | null; digits?: string | null; brand?: string | null;
  wallet?: string | null; tip?: number | null; refund?: boolean; typedDigits?: boolean; state?: string; readStatus?: string }
function receipt(r: ReceiptInput = {}): number {
  const id = Number(db.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, card_charge, card_last_four, card_brand, wallet, tip, is_refund)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(r.state ?? 'open', r.readStatus ?? 'read', r.store === undefined ? 'Sample Tacos' : r.store, r.date ?? '2026-12-18', r.total ?? 25.7,
    r.cardCharge ?? null, r.digits === undefined ? '6650' : r.digits, r.brand ?? null, r.wallet ?? null, r.tip ?? null, r.refund ? 1 : 0).lastInsertRowid);
  if (r.typedDigits) db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'typed')").run(id);
  return id;
}

const run = () => runReceiptMatching(db, { today: TODAY });
const matchOf = (receiptId: number) => db.prepare('SELECT transaction_id AS t, matched_by AS by FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { t: number; by: string } | undefined;
const evidenceOf = (receiptId: number) => db.prepare('SELECT account_id AS a, last_four AS d, how FROM receipt_card_evidence WHERE receipt_id = ?').get(receiptId) as { a: number; d: string; how: string } | undefined;
const clue = (digits: string | null, accountId: number, except: number | null = null) => cardClue(loadCardBook(db, except), digits, accountId);

beforeEach(() => {
  db = fixture();
  handle.current = db;
  nextAccount = 1;
});

describe('a first wallet receipt', () => {
  it('attaches by itself when the store agrees, notes the new number, and asks a person to look in Review', () => {
    const johnVisa = account("John's Visa", '4416');
    const t = charge(johnVisa, '2026-12-19', 25.7, 'AplPay TST* SAMPLE TACOS');
    const r = receipt({ digits: '6650', wallet: 'APPLE PAY' });

    expect(clue('6650', johnVisa)).toBe('new');
    expect(run().matched).toBe(1);

    expect(matchOf(r)).toEqual({ t, by: 'auto' });
    expect(evidenceOf(r)).toEqual({ a: johnVisa, d: '6650', how: 'auto' });
    const review = db.prepare('SELECT status, note FROM transaction_reviews WHERE transaction_id = ?').get(t) as { status: string; note: string };
    expect(review.status).toBe('open');
    expect(review.note).toBe("Receipt from Sample Tacos ($25.70) matched by itself. Noted ····6650 for John's Visa.");
    // One automatic note is not trust yet.
    expect(clue('6650', johnVisa)).toBe('new');
  });

  it('waits when the bank text does not name the store, and shows the charge as a suggestion', () => {
    const johnVisa = account("John's Visa", '4416');
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 8841 MPLS');
    const r = receipt({ digits: '6650' });

    expect(run().matched).toBe(0);
    expect(matchOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r)).toMatchObject([{ transactionId: t, card: 'new', store: false, eligible: false }]);
    expect(stageOf(db, r, TODAY)).toEqual({ stage: 'needs', reason: 'pick' });
  });

  it('is not attached by amount and date alone, even for the only charge, with the digits unreadable', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SOMETHING ELSE ENTIRELY');
    receipt({ digits: null });
    expect(run().matched).toBe(0);
  });
});

describe('learning a number and forgetting it', () => {
  function twoTrusting() {
    const johnVisa = account("John's Visa", '4416');
    const t1 = charge(johnVisa, '2026-12-10', 12.0, 'AplPay SAMPLE TACOS');
    const t2 = charge(johnVisa, '2026-12-12', 18.5, 'AplPay SAMPLE TACOS');
    const r1 = receipt({ date: '2026-12-10', total: 12.0 });
    const r2 = receipt({ date: '2026-12-12', total: 18.5 });
    return { johnVisa, t1, t2, r1, r2 };
  }

  it('trusts the number after a second receipt matched the same account automatically', () => {
    const { johnVisa, r1, r2 } = twoTrusting();
    expect(run().matched).toBe(2);
    expect(clue('6650', johnVisa)).toBe('match');

    // With the number trusted, a receipt whose store the bank garbled attaches on the card alone.
    const t3 = charge(johnVisa, '2026-12-15', 9.99, 'POS 8841 MPLS');
    const r3 = receipt({ date: '2026-12-15', total: 9.99, store: 'Sample Tacos' });
    expect(run().matched).toBe(1);
    expect(matchOf(r3)?.t).toBe(t3);
    expect([evidenceOf(r1)?.how, evidenceOf(r2)?.how, evidenceOf(r3)?.how]).toEqual(['auto', 'auto', 'auto']);
  });

  it('forgets the number when one of the two matches is undone, and trusts it again when it is matched anew', () => {
    const { johnVisa, r1 } = twoTrusting();
    run();
    expect(clue('6650', johnVisa)).toBe('match');
    expect(unmatchReceipt(db, r1)).toBe(true);
    expect(evidenceOf(r1)).toBeUndefined();
    expect(clue('6650', johnVisa)).toBe('new');
    expect(run().matched).toBe(1); // r1 attaches again, with its store agreeing
    expect(clue('6650', johnVisa)).toBe('match');
  });

  it('forgets what only the match taught when its receipt or its transaction is deleted', () => {
    const { johnVisa, t1, r2 } = twoTrusting();
    run();
    db.prepare('DELETE FROM transactions WHERE id = ?').run(t1); // the cascade drops the link, the trigger the evidence
    expect(clue('6650', johnVisa)).toBe('new');
    db.prepare('DELETE FROM receipts WHERE id = ?').run(r2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
  });

  it('trusts a number at once when a person picks the charge, confirms with Looks right, or typed the digits', () => {
    const johnVisa = account("John's Visa");
    const t = charge(johnVisa, '2026-12-19', 25.7, 'POS 8841');
    const picked = receipt({ digits: '1111' });
    expect(attachReceipt(db, picked, t, { by: 'manual' })).toMatchObject({ ok: true });
    expect(evidenceOf(picked)?.how).toBe('picked');
    expect(clue('1111', johnVisa)).toBe('match');
    unmatchReceipt(db, picked);

    const typed = receipt({ digits: '2222', typedDigits: true });
    attachReceipt(db, typed, t, { by: 'manual' });
    expect(evidenceOf(typed)?.how).toBe('typed');
    expect(clue('2222', johnVisa)).toBe('match');
    unmatchReceipt(db, typed);

    db.prepare('UPDATE transactions SET category_id = 1 WHERE id = ?').run(t); // Review never closes an uncategorized charge
    const auto = receipt({ digits: '3333', store: 'Pos 8841' });
    expect(run().matched).toBe(1);
    expect(evidenceOf(auto)?.how).toBe('auto');
    expect(clue('3333', johnVisa)).toBe('new');
    expect(confirmReceiptMatch(db, auto, 1)).toBe(true);
    expect(evidenceOf(auto)?.how).toBe('confirmed');
    expect(clue('3333', johnVisa)).toBe('match');
    expect((db.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(t) as { status: string }).status).toBe('resolved');
  });

  it('Not this card forgets the number for that account, keeps the link, and automatic matching never relearns it', () => {
    const johnVisa = account("John's Visa", '4416');
    const janeVisa = account("Jane's Visa", '5521');
    const t1 = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r1 = receipt({ digits: '6650' });
    run();
    expect(matchOf(r1)?.t).toBe(t1);
    db.prepare('UPDATE transactions SET category_id = 1 WHERE id = ?').run(t1);

    expect(rejectCardLink(db, r1, { accountId: null })).toBe(true);
    expect(matchOf(r1)?.t).toBe(t1);
    expect(evidenceOf(r1)).toBeUndefined();
    expect(db.prepare('SELECT account_id AS a, last_four AS d FROM receipt_card_refusals').all()).toEqual([{ a: johnVisa, d: '6650' }]);
    expect((db.prepare('SELECT category_id FROM transactions WHERE id = ?').get(t1) as { category_id: number }).category_id).toBe(1);

    const t2 = charge(johnVisa, '2026-12-19', 8.0, 'SAMPLE TACOS');
    const r2 = receipt({ digits: '6650', total: 8.0 });
    run();
    expect(matchOf(r2)?.t).toBe(t2);
    expect(evidenceOf(r2)).toBeUndefined(); // attached on the store, but the number is not relearned

    // Naming the right account instead records it there, as a person's pick.
    rejectCardLink(db, r1, { accountId: janeVisa });
    expect(evidenceOf(r1)).toEqual({ a: janeVisa, d: '6650', how: 'picked' });
  });

  it('never records automatic evidence for digits trusted on another account, but a person pick may and then narrows', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const r = receipt({ digits: '4416' });
    expect(recordEvidence(db, { receiptId: r, accountId: jane, digits: '4416', brand: null, how: 'auto' })).toBe(false);
    expect(evidenceOf(r)).toBeUndefined();
    expect(recordEvidence(db, { receiptId: r, accountId: jane, digits: '4416', brand: null, how: 'picked' })).toBe(true);
    expect([clue('4416', john), clue('4416', jane)]).toEqual(['match', 'match']);
  });

  it('follows a corrected number: the evidence is rewritten, and dropped when the digits become unreadable', () => {
    const johnVisa = account("John's Visa", '4416');
    charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    run();
    db.prepare('UPDATE receipts SET card_last_four = ? WHERE id = ?').run('6651', r);
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toEqual({ a: johnVisa, d: '6651', how: 'auto' });
    db.prepare('UPDATE receipts SET card_last_four = NULL WHERE id = ?').run(r);
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
  });
});

describe('the card clue', () => {
  it('has four values and only a conflict contradicts', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    expect(clue('4416', john)).toBe('match');
    expect(clue('4416', jane)).toBe('conflict'); // typed for another account only
    expect(clue('9999', john)).toBe('new');      // a number nobody has seen is new, not wrong
    expect(clue(null, john)).toBe('unknown');
    expect(clue('R733', john)).toBe('unknown');
  });

  it('blocks an automatic match to an account that only another account carries', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    charge(jane, '2026-12-19', 25.7, 'SAMPLE TACOS');
    receipt({ digits: '4416' });
    expect(run().matched).toBe(0);
    expect(john).toBeGreaterThan(0);
  });

  it('narrows a shared number to both accounts without breaking the tie between them', () => {
    const a = account('Joint Visa', '4416');
    const b = account("John's Visa", null);
    db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(b, '4416');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    charge(b, '2026-12-19', 25.7, 'SAMPLE TACOS');
    receipt({ digits: '4416' });
    expect([clue('4416', a), clue('4416', b)]).toEqual(['match', 'match']);
    expect(run().matched).toBe(0);
  });

  it('learns a replacement plastic number on its first receipt and leaves a one-off online number neutral', () => {
    const john = account("John's Visa", '4416');
    charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const replacement = receipt({ digits: '7788' });
    run();
    expect(evidenceOf(replacement)).toEqual({ a: john, d: '7788', how: 'auto' });

    // A virtual number used once: matched on the store, learned as a single note, and never trusted or blocking.
    charge(john, '2026-12-20', 14.0, 'SAMPLE TACOS');
    const oneOff = receipt({ digits: '0042', total: 14.0, date: '2026-12-20' });
    run();
    expect(matchOf(oneOff)).toBeDefined();
    expect(clue('0042', john)).toBe('new');
    // A later receipt carrying that number with a garbled store does not attach on the number alone.
    charge(john, '2026-12-21', 5.0, 'POS 77');
    receipt({ digits: '0042', total: 5.0, date: '2026-12-21' });
    expect(run().matched).toBe(0);
  });
});

describe('what has to agree', () => {
  it('attaches only inside the window: one day before to five days after the receipt', () => {
    const a = account('Sample Checking');
    const edge = [['2026-12-17', true], ['2026-12-23', true], ['2026-12-16', false], ['2026-12-24', false]] as const;
    for (const [date, inside] of edge) {
      db.exec('DELETE FROM receipt_matches; DELETE FROM receipts; DELETE FROM transactions;');
      charge(a, date, 25.7, 'SAMPLE TACOS');
      receipt({ date: '2026-12-18' });
      expect(run().matched, date).toBe(inside ? 1 : 0);
    }
  });

  it('needs the amount exact to the cent, and takes the card tender line when several payments were used', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.71, 'SAMPLE TACOS');
    receipt({ total: 25.7 });
    expect(run().matched).toBe(0);

    db.exec('DELETE FROM receipts');
    charge(a, '2026-12-18', 10.0, 'SAMPLE TACOS');
    const split = receipt({ total: 25.7, cardCharge: 10.0 }); // a gift card paid the rest
    expect(run().matched).toBe(1);
    expect(matchOf(split)).toBeDefined();
  });

  it('refuses a tie between two charges that both fit, and between two receipts for one charge', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    receipt({ digits: null });
    expect(run().matched).toBe(0);

    db.exec('DELETE FROM transactions; DELETE FROM receipts;');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    receipt({ digits: null });
    receipt({ digits: null });
    expect(run().matched).toBe(0);
  });

  it('prefers a charge that agrees on both the card and the store over one that agrees on the card only', () => {
    const a = account('Joint Visa', '6650');
    const b = account("John's Visa", null);
    db.prepare('INSERT INTO account_card_numbers (account_id, last_four) VALUES (?, ?)').run(b, '6650');
    const named = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    charge(b, '2026-12-19', 25.7, 'POS 8841 MPLS');
    const r = receipt({ digits: '6650' });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(named);
  });

  it('lets a wallet marker or a learned brand break an otherwise equal tie, and never attach alone', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const plain = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const phone = charge(jane, '2026-12-19', 25.7, 'GglPay SAMPLE TACOS');
    const r = receipt({ digits: '6650', wallet: 'GOOGLE PAY' });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(phone);
    unmatchReceipt(db, r);

    // The same tie with no wallet word on the receipt stays a tie: a missing marker counts for nothing.
    db.prepare('UPDATE receipts SET wallet = NULL WHERE id = ?').run(r);
    expect(run().matched).toBe(0);

    // A brand learned for one account (from a trusted match) breaks the tie; a misread brand never blocks.
    db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, brand, how) VALUES (?, ?, '4416', 'VISA', 'picked')").run(receipt({ digits: '4416', state: 'aside' }), john);
    db.prepare("UPDATE receipts SET card_brand = 'VISA' WHERE id = ?").run(r);
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(plain);

    const lone = charge(jane, '2026-12-19', 7.0, 'SAMPLE TACOS');
    const misread = receipt({ digits: '8888', total: 7.0, brand: 'DISCOVER' });
    expect(run().matched).toBe(1);
    expect(matchOf(misread)?.t).toBe(lone);
  });

  it('never attaches by itself to a charge above a tip-line receipt total, but suggests it', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 29.5, 'SAMPLE TACOS');
    const r = receipt({ total: 25.0, tip: 0 });
    expect(run().matched).toBe(0);
    expect(suggestionsFor(db, r)).toMatchObject([{ transactionId: t, tipSuggestion: true, eligible: false }]);
    charge(a, '2026-12-19', 40.0, 'SAMPLE TACOS'); // more than 30% above
    expect(suggestionsFor(db, r)).toHaveLength(1);
  });

  it('matches a refund receipt only to money coming in', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS'); // money out
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const r = receipt({ refund: true });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(back);
  });

  it('stops looking 60 days after the purchase and leaves the receipt in Needs you after 14', () => {
    const a = account('Sample Checking');
    charge(a, '2026-10-05', 25.7, 'SAMPLE TACOS');
    const old = receipt({ date: '2026-10-01' }); // 80 days before TODAY
    expect(run().matched).toBe(0);
    expect(matchOf(old)).toBeUndefined();

    const fresh = receipt({ date: '2026-12-10' });
    expect(stageOf(db, fresh, '2026-12-20')).toEqual({ stage: 'waiting', reason: 'waiting_for_bank' });
    expect(stageOf(db, fresh, '2026-12-24')).toEqual({ stage: 'needs', reason: 'no_charge_yet' });
  });

  it('does not run on a receipt that is unread, set aside or paid in cash', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    receipt({ readStatus: 'queued' });
    receipt({ state: 'aside' });
    receipt({ state: 'cash' });
    expect(run().matched).toBe(0);
  });

  it('does nothing automatic while the Match receipts automatically switch is off', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    const r = receipt();
    setConfig(db, MATCH_AUTO_KEY, '0');
    expect(run().matched).toBe(0);
    expect(suggestionsFor(db, r)).toHaveLength(1);
    setConfig(db, MATCH_AUTO_KEY, '1');
    expect(run().matched).toBe(1);
  });
});

describe('store names', () => {
  it('drops wallet prefixes inside the matcher only', () => {
    expect(stripWalletPrefix('AplPay TST* SAMPLE TACOS')).toBe('TST* SAMPLE TACOS');
    expect(stripWalletPrefix('GGL PAY Target')).toBe('Target');
    expect(stripWalletPrefix('APL PAY*Target')).toBe('Target');
    expect(stripWalletPrefix('Target AplPay')).toBe('Target AplPay');
    expect(storesAgree('Sample Tacos', ['GglPay TST* SAMPLE TACOS'])).toBe(true);
    expect(storesAgree('TARGET', ['AplPay TARGET 00012345 MINNEAPOLIS MN'])).toBe(true);
    expect(storesAgree('Whole Foods Market', ['WHOLEFDS 10234'])).toBe(true); // the shared brand aliases do the work
    expect(storesAgree('Whole Foods Market', ['Sample Tacos'])).toBe(false);
    expect(storesAgree('Target', ['Targeted Ads Co'])).toBe(false);
    expect(storesAgree(null, ['Target'])).toBe(false);
  });
});

describe('what matching leaves alone', () => {
  it('changes no category, split or note, and stores them as they were for the splitting step', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    db.prepare('UPDATE transactions SET category_id = 1, note = ? WHERE id = ?').run('by hand', t);
    db.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, note) VALUES (?, 1, 20, ?), (?, 2, 5.7, NULL)').run(t, 'milk', t);
    const before = () => ({
      txn: db.prepare('SELECT category_id, note, amount, needs_review FROM transactions WHERE id = ?').get(t),
      splits: db.prepare('SELECT category_id, amount, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t),
    });
    const was = before();
    const r = receipt();
    run();
    expect(matchOf(r)).toBeDefined();
    expect(before().splits).toEqual(was.splits);
    expect(before().txn).toEqual({ ...(was.txn as object), needs_review: 1 }); // only the Review flag changes
    const snap = JSON.parse((db.prepare('SELECT before_json AS j FROM receipt_matches WHERE receipt_id = ?').get(r) as { j: string }).j);
    expect(snap).toMatchObject({ categoryId: 1, note: 'by hand', splits: [{ categoryId: 1, amount: 20, note: 'milk' }, { categoryId: 2, amount: 5.7 }] });
    unmatchReceipt(db, r);
    expect(before().splits).toEqual(was.splits);
  });

  it('lets a person pick a charge whose amount differs, keeps the difference, and refuses a charge or receipt already linked', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 27.0, 'POS 1');
    const r = receipt({ total: 25.7, state: 'aside' });
    expect(attachReceipt(db, r, t, { by: 'manual' })).toMatchObject({ ok: true });
    const clues = JSON.parse((db.prepare('SELECT clues_json AS c FROM receipt_matches WHERE receipt_id = ?').get(r) as { c: string }).c);
    expect(clues).toMatchObject({ amount: 'differs', amountDifference: 1.3 });
    expect((db.prepare('SELECT state FROM receipts WHERE id = ?').get(r) as { state: string }).state).toBe('open');
    expect(attachReceipt(db, receipt(), t, { by: 'manual' })).toEqual({ ok: false, reason: 'transaction_matched' });
    expect(attachReceipt(db, r, charge(a, '2026-12-19', 1, 'x'), { by: 'manual' })).toEqual({ ok: false, reason: 'receipt_matched' });
    expect(linkedCardClue(db, r)).toMatchObject({ clue: 'new', accountName: 'Sample Checking', how: 'picked' });
  });
});
