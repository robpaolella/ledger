import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';

const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', () => ({ get sqlite() { return handle.current; } }));

import {
  attachReceipt, confirmReceiptMatch, MATCH_AUTO_KEY, rejectCardLink, runAutomaticAttach, runReceiptMatching, stageOf, stripWalletPrefix, storesAgree,
  suggestionsFor, unmatchReceipt, linkedCardClue, pendingLooks, reviewTakenOver, refreshEvidence, chargeAccountChanged, releaseReceiptLink,
} from '../src/services/receiptMatch.js';
import { cardClue, loadCardBook, recordEvidence } from '../src/services/receiptCards.js';
import { setConfig } from '../src/services/appConfig.js';
import { parseReceiptText } from '../src/services/receiptParser.js';
import { failClosedTender } from '../src/services/receiptPaymentGuard.js';
import { resetReading } from '../src/services/receipts.js';

// Intent (LEDG-41 receipt-matching, amended by LEDG-49 "Wallet receipts can match with no setup by
// learning each phone's number"): a receipt attaches to a posted charge by itself only when amount
// and date agree plus the store (or, for a purchase but never a refund, the card), nothing
// contradicts and nothing is as good; phone-wallet numbers are learned from matches and forgotten when the match is undone. All names, stores and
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

interface ReceiptInput { store?: string | null; date?: string; total?: number | null; cardCharge?: number | null; digits?: string | null; brand?: string | null;
  wallet?: string | null; tender?: string | null; tip?: number | null; refund?: boolean; typedDigits?: boolean; state?: string; readStatus?: string }
function receipt(r: ReceiptInput = {}): number {
  const id = Number(db.prepare(`
    INSERT INTO receipts (state, read_status, store_name, purchase_date, total, card_charge, card_last_four, card_brand, wallet, tender, tip, is_refund)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(r.state ?? 'open', r.readStatus ?? 'read', r.store === undefined ? 'Sample Tacos' : r.store, r.date ?? '2026-12-18', r.total === undefined ? 25.7 : r.total,
    r.cardCharge ?? null, r.digits === undefined ? '6650' : r.digits, r.brand ?? null, r.wallet ?? null, r.tender === undefined ? 'card' : r.tender, r.tip ?? null, r.refund ? 1 : 0).lastInsertRowid);
  if (r.typedDigits) db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'typed')").run(id);
  return id;
}

const run = () => runAutomaticAttach(db, { today: TODAY });
const matchOf = (receiptId: number) => db.prepare('SELECT transaction_id AS t, matched_by AS by FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { t: number; by: string } | undefined;
const evidenceOf = (receiptId: number) => db.prepare('SELECT account_id AS a, last_four AS d, how FROM receipt_card_evidence WHERE receipt_id = ?').get(receiptId) as { a: number; d: string; how: string } | undefined;
const clue = (digits: string | null, accountId: number, except: number | null = null) => cardClue(loadCardBook(db, except), digits, accountId);

beforeEach(() => {
  db = fixture();
  handle.current = db;
  nextAccount = 1;
  // The rules below describe the matcher when automatic attaching is switched on; by default it is off.
  setConfig(db, MATCH_AUTO_KEY, '1');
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
    expect(review.note).toBe('Receipt from Sample Tacos ($25.70) matched by itself.');
    expect(pendingLooks(db)).toMatchObject([{ noted: { lastFour: '6650', accountName: "John's Visa" } }]);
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
    expect(stageOf(db, r, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });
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
    // Undo is final for the automatic matcher: the same pair is not linked again by a later run.
    expect(run().matched).toBe(0);
    expect(clue('6650', johnVisa)).toBe('new');
    // A person's own pick of the same charge is still possible, and trusts the number at once.
    const t1 = db.prepare('SELECT id FROM transactions ORDER BY id LIMIT 1').get() as { id: number };
    expect(attachReceipt(db, r1, t1.id, { by: 'manual' })).toMatchObject({ ok: true });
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
    expect(evidenceOf(r)).toBeUndefined(); // a note the matcher made for other digits does not follow a new number
    refreshEvidence(db, r, { typedEdit: true });
    expect(evidenceOf(r)).toEqual({ a: johnVisa, d: '6651', how: 'typed' });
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
    db.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(r); // start over: an Undo would be remembered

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

  it('keeps an unrelated credit on the same card out of a refund, while a credit at the store attaches and the credit stays a manual pick', () => {
    const a = account('Sample Checking', '6650');
    const unrelated = charge(a, '2026-12-19', -25.7, 'PAYROLL ADJUSTMENT');
    const r = receipt({ refund: true });
    expect(run().matched).toBe(0);
    expect(matchOf(r)).toBeUndefined();
    expect(unrelated).toBeGreaterThan(0);
    expect(suggestionsFor(db, r)).toEqual([]); // a refund is offered only a credit at its store
    const genuine = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(genuine);
  });

  it('takes a parsed wrapped cash slip nowhere and teaches only the bank tender\'s digits when gift digits come first', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 25.70 N', 'TOTAL 25.70', ...tender].join('\n'));
    const cash = slip('CASH', 'AMOUNT 25.70');
    const rc = receipt({ date: '2026-12-19', tender: cash.tender, cardCharge: cash.cardCharge, digits: cash.cardLastFour });
    expect(run().matched).toBe(0);
    expect(matchOf(rc)).toBeUndefined();

    const paidBy = slip('PAID BY CASH 25.70');
    const rp = receipt({ date: '2026-12-19', tender: paidBy.tender, cardCharge: paidBy.cardCharge, digits: paidBy.cardLastFour });
    expect(run().matched).toBe(0);
    expect(matchOf(rp)).toBeUndefined();

    for (const tender of [['PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222', 'AMOUNT 25.70'], ['PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222'], ['VISA ****1111', 'AMOUNT 25.70 CARD ****2222'], ['VISA ****1111 50.00 MASTERCARD ****2222 25.70'], ['VISA X1111 25.70', 'CARD X2222'], ['CASH 25.70 LOYALTY ACCOUNT ****2222'], ['CARD X1111 10.00', 'CARD X2222 25.70'], ['CASH 25.70 REF #1234'], ['GIFT CARD 25.70', 'AMOUNT 25.70 CARD ****1234'], ['GIFT CARD ****1234 25.70', 'AMOUNT 25.70 VISA ****1234'], ['VISA 25.70', 'PAID BY DEBIT ****2222', 'AMOUNT 25.70'], ['VISA 25.70', 'DEBIT ****2222', 'AMOUNT 25.70'], ['CREDIT ****1111 25.70', 'PAID BY DEBIT ****1111', 'AMOUNT 25.70'], ['VISA 25.70', 'PAID BY CARD ****2222', 'AMOUNT 25.70'], ['CREDIT ****1111 25.70', 'PAID BY DEBIT ****1111'], ['PAID BY CREDIT ****1111', 'PAID BY DEBIT ****1111', 'AMOUNT 25.70'], ['PAID BY CARD X1111', 'PAYMENT BY CARD X2222', 'AMOUNT 12.00']]) {
      const two = slip(...tender);
      const rt = receipt({ date: '2026-12-19', tender: two.tender, cardCharge: two.cardCharge, digits: two.cardLastFour });
      expect(run().matched).toBe(0);
      expect(matchOf(rt)).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence WHERE receipt_id = ?').get(rt)).toEqual({ n: 0 });
    }

    const repeat = slip('VISA ****1111 25.70', 'CARD ****1111', 'AMOUNT 25.70');
    const rr = receipt({ date: '2026-12-19', tender: repeat.tender, cardCharge: repeat.cardCharge, digits: repeat.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rr) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rr);

    const wrapd = slip('VISA 25.70', '****1111', 'AMOUNT 25.70');
    const rw = receipt({ date: '2026-12-19', tender: wrapd.tender, cardCharge: wrapd.cardCharge, digits: wrapd.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rw) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rw);

    const credit = slip('VISA ****1111 25.70', 'CREDIT CARD ****1111', 'AMOUNT 25.70');
    const rcd = receipt({ date: '2026-12-19', tender: credit.tender, cardCharge: credit.cardCharge, digits: credit.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rcd) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rcd);

    const lateX = slip('VISA 25.70', 'AMOUNT 25.70 X1111');
    const rlx = receipt({ date: '2026-12-19', tender: lateX.tender, cardCharge: lateX.cardCharge, digits: lateX.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rlx) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rlx);

    const wrappedGift = slip('GIFT CARD 5.00', 'PAID BY CARD X1111', 'AMOUNT 25.70');
    const rwg = receipt({ date: '2026-12-19', tender: wrappedGift.tender, cardCharge: wrappedGift.cardCharge, digits: wrappedGift.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rwg) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rwg);

    const firstWrapped = slip('PAID BY CARD X1111', 'AMOUNT 25.70');
    const rfw = receipt({ date: '2026-12-19', tender: firstWrapped.tender, cardCharge: firstWrapped.cardCharge, digits: firstWrapped.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rfw) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rfw);

    const seg = slip('VISA ****1111 25.70 MEMBER ID: 123-****2222');
    const rs = receipt({ date: '2026-12-19', tender: seg.tender, cardCharge: seg.cardCharge, digits: seg.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rs) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rs);

    const spaced = slip('GIFT CARD 5.00', 'PAID BY VISA X1111 25.70 MEMBER ID: 123 - ****2222');
    const rg = receipt({ date: '2026-12-19', tender: spaced.tender, cardCharge: spaced.cardCharge, digits: spaced.cardLastFour });
    expect(run().matched).toBe(1);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rg) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rg);

    const inline = slip('VISA ****1111 25.70 LOYALTY ACCOUNT ****2222');
    const ri = receipt({ date: '2026-12-19', tender: inline.tender, cardCharge: inline.cardCharge, digits: inline.cardLastFour });
    expect(run().matched).toBe(1);
    expect(matchOf(ri)).toBeDefined();
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(ri) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, ri);

    const loyal = slip('VISA ****1111 25.70', 'LOYALTY ACCOUNT ****2222');
    const rl = receipt({ date: '2026-12-19', tender: loyal.tender, cardCharge: loyal.cardCharge, digits: loyal.cardLastFour });
    expect(run().matched).toBe(1);
    expect(matchOf(rl)).toBeDefined();
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rl) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
    unmatchReceipt(db, rl);

    const mixed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 25.70 N', 'TOTAL 55.70', 'GIFT CARD 30.00', 'CARD ****1234', 'PAID BY DEBIT ****1111 25.70'].join('\n'));
    const rm = receipt({ tender: mixed.tender, cardCharge: mixed.cardCharge, digits: mixed.cardLastFour, total: 55.7, date: '2026-12-19' });
    expect(run().matched).toBe(1);
    expect(matchOf(rm)).toBeDefined();
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(rm) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
  });

  it('attaches an explicitly named card payment at its own amount, never the grand total, with or without readable digits', () => {
    // LEDG-41: the amount the particular card paid. The $80 total, the $50 payment and a $2 fee are all posted, so only the tender amount picks the right one.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 80, 'SAMPLE TACOS');
    const paid = charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    charge(a, '2026-12-19', 2, 'SAMPLE TACOS');
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    const evidence = (id: number) => (db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(id) as { last_four: string }[]).map((e) => e.last_four);

    for (const [tender, learned] of [[['PAID BY CARD X1111', 'PAYMENT 50.00'], ['1111']], [['PAID BY CARD', 'AMOUNT 50.00'], []], [['PAID BY CARD 50.00'], []], [['PAID BY CARD', 'VISA X1111 50.00'], ['1111']], [['PAID BY CARD', 'CARD 50.00'], []], [['PAID BY CARD', 'CARD PROCESSING FEE 2.00', 'AMOUNT 50.00'], []], [['PAID BY CARD', 'CREDIT CARD SURCHARGE 2.00', 'AMOUNT 50.00'], []], [['VISA ****1111 50.00 INCLUDES SERVICE CHARGE 2.00'], ['1111']], [['PAID BY CARD', 'AMOUNT 50.00 INCLUDES SERVICE CHARGE 2.00'], []], [['PAID BY CARD', 'PAYMENT PROCESSING FEE 2.00', 'AMOUNT 50.00'], []], [['PAID BY CARD 50.00', 'CARD PROCESSING FEE ****2222 2.00'], []], [['PAID BY CARD 50.00', 'CARD PROCESSING FEE 2.00', 'X1111'], ['1111']], [['PAID BY CARD 50.00', 'X1111'], ['1111']], [['CARD X1111,50.00'], ['1111']], [['VISA 50.00 WITH CARD (****1111) SERVICE CHARGE 2.00'], ['1111']], [['CASH', 'CARD ****1111 50.00'], ['1111']], [['CASH 30.00', 'CARD ****1111', 'AMOUNT 50.00'], ['1111']]] as [string[], string[]][]) {
      const parsed = slip(...tender);
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: 50 });
      const r = receipt({ date: '2026-12-19', total: 80, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(1);
      expect(matchOf(r)?.t).toBe(paid);
      expect(evidence(r)).toEqual(learned);
      unmatchReceipt(db, r);
    }

    // A four-digit price beside CARD is an amount; each slip has its own charge so an earlier one cannot rival it.
    for (const [price, line, learned] of [['1250.00', 'VISA CARD 1250.00', []], ['1260.00', 'VISA X1111 CARD 1260.00', ['1111']]] as [string, string, string[]][]) {
      const big = charge(a, '2026-12-19', Number(price), 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', `TACO ${price} N`, `TOTAL ${price}`, line].join('\n'));
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: Number(price) });
      const r = receipt({ date: '2026-12-19', total: Number(price), tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(1);
      expect(matchOf(r)?.t).toBe(big);
      expect(evidence(r)).toEqual(learned);
      unmatchReceipt(db, r);
    }
  });

  it('keeps a bare priced CARD row under a gift payment out of the bank payment', () => {
    // LEDG-41: only a bank card's own payment matches a bank charge; the gift payment's detail row does not.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 30, 'SAMPLE TACOS');
    for (const tender of [['GIFT CARD 30.00', 'CARD 30.00'], ['CARD 30.00 GIFT CARD'], ['GIFT CARD ****1234 30.00', 'CARD ****1234 30.00'], ['CASH 30.00 INCLUDES SERVICE CHARGE'], ['GIFT CARD', 'CARD ****1234', 'AMOUNT 30.00', 'CARD ****1234 30.00'], ['GIFT CARD', 'AMOUNT 30.00 CARD ****1234', 'CARD ****1234 30.00'], ['GIFT CARD', 'CARD ****1234 30.00']]) {
      const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 30.00 N', 'TOTAL 30.00', ...tender].join('\n'));
      expect(parsed).toMatchObject({ cardCharge: null, cardLastFour: null });
      expect(['other', 'cash']).toContain(parsed.tender);
      const r = receipt({ date: '2026-12-19', total: 30, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(0);
      expect(matchOf(r)).toBeUndefined();
    }
  });

  it('reads the receipt total without a trailing fee or a fee-only row, so an unreadable card amount falls back to the real payment', () => {
    // LEDG-41: the amount the card paid; a $2 service charge or a fees row is not the total.
    const a = account('Sample Checking');
    const rows = [['TOTAL 52.00 INCLUDES SERVICE CHARGE 2.00'], ['TOTAL FEES 2.00', 'TOTAL 52.00'], ['TOTAL 52.00 (INCLUDES TAX AND SERVICE CHARGE 2.00)'], ['TOTAL 52.00 (TAX + SERVICE CHARGE 2.00)'], ['TOTAL 52.00 (2.00 SERVICE CHARGE INCLUDED)'], ['TOTAL 52.00 (TAX 1.50 + SERVICE CHARGE 0.50)']];
    rows.forEach((total, i) => {
      const iso = new Date(Date.UTC(2026, 10, 2 + i * 7)).toISOString().slice(0, 10); // a week apart, clear of each other's date window
      const [, mm, dd] = iso.split('-');
      charge(a, iso, 2, 'SAMPLE TACOS');
      const paid = charge(a, iso, 52, 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', `${mm}/${dd}/2026`, 'TACO 50.00 N', ...total, 'VISA ****1111'].join('\n'));
      expect(parsed).toMatchObject({ total: 52, tax: null, cardCharge: null, cardLastFour: '1111' });
      const r = receipt({ date: iso, total: parsed.total ?? undefined, tender: parsed.tender, cardCharge: parsed.cardCharge ?? undefined, digits: parsed.cardLastFour ?? undefined });
      run();
      expect(matchOf(r)?.t).toBe(paid);
    });
  });

  it('keeps a card surcharge printed after its amount out of the payment, and a final grand total from hiding the printed payments', () => {
    // LEDG-41: the amount the particular card paid, never a fee and never the grand total printed below the payments.
    const a = account('Sample Checking');
    const cases: [string[], number, number][] = [
      [['TOTAL 50.00', 'VISA ****1111 50.00 2.00 CREDIT CARD SURCHARGE'], 2, 50],
      [['TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL 80.00'], 80, 50],
      [['TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING 2.00 FEE'], 2, 50],
      [['TACO 80.00 N', 'GIFT CARD 30.00', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], 30, 50],
      [['TACO 80.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], 30, 50],
      [['TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING CARD ****2222 2.00 FEE'], 2, 50],
      [['TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00'], 2, 50],
      [['TACO 80.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00'], 30, 50],
    ];
    for (const [i, [rows, rival, amount]] of cases.entries()) {
      const date = new Date(Date.UTC(2026, 10, 2 + i * 7)).toISOString().slice(0, 10);
      charge(a, date, rival, 'SAMPLE TACOS');
      const paid = charge(a, date, amount, 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`, ...rows].join('\n'));
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: amount, cardLastFour: '1111' });
      const r = receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(1);
      expect(matchOf(r)?.t).toBe(paid);
      expect(evidenceOf(r)).toMatchObject({ a, d: '1111' });
    }
    for (const [i, label] of ['TOTAL 52.00 2.00 CREDIT CARD SURCHARGE', 'TOTAL 52.00 CREDIT CARD 2.00 SURCHARGE', 'TOTAL 52.00 VISA CREDIT CARD 2.00 SURCHARGE', 'TOTAL 52.00 VISA CREDIT CARD ****2222 2.00 SURCHARGE', 'AMOUNT DUE 52.00 VISA CREDIT CARD ****2222 2.00 SURCHARGE', 'TOTAL 52.00 PAYMENT PROCESSING 2.00 FEE', 'AMOUNT DUE 52.00 PAYMENT PROCESSING 2.00 FEE', 'TOTAL 52.00 PAYMENT PROCESSING CARD ****2222 2.00 FEE', 'AMOUNT DUE 52.00 PAYMENT PROCESSING CARD ****2222 2.00 FEE', 'TOTAL 52.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00', 'AMOUNT DUE 52.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00', 'AMOUNT DUE 52.00 CREDIT CARD 2.00 SURCHARGE', 'AMOUNT DUE 52.00 VISA CREDIT CARD 2.00 SURCHARGE'].entries()) {
      const date = new Date(Date.UTC(2026, 10, 28 + i * 3)).toISOString().slice(0, 10);
      charge(a, date, 2, 'SAMPLE TACOS');
      const total = charge(a, date, 52, 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`, 'BREAD 50.00 N', label, 'VISA ****1111'].join('\n'));
      expect(parsed).toMatchObject({ total: 52, cardCharge: null });
      const r = receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      run();
      expect(matchOf(r)?.t).toBe(total);
    }
    // A marked fee row named CARD PROCESSING FEE is no purchase, so the items stay the taco and the exact $52 charge links.
    charge(a, '2026-12-05', 2, 'SAMPLE TACOS');
    const fee = charge(a, '2026-12-05', 52, 'SAMPLE TACOS');
    const marked = parseReceiptText(['SAMPLE TACOS', '12/05/2026', 'TACO 50.00 N', 'CARD PROCESSING FEE 2.00 N', 'TOTAL 52.00', 'VISA ****1111 52.00'].join('\n'));
    expect(marked.items.map((i) => i.description)).toEqual(['TACO']);
    const m = receipt({ date: '2026-12-05', total: marked.total, tender: marked.tender, cardCharge: marked.cardCharge, digits: marked.cardLastFour });
    run();
    expect(matchOf(m)?.t).toBe(fee);
    // A processing note with its own card and no readable digits on the payment links the exact $50 charge and teaches nothing.
    charge(a, '2026-12-11', 2, 'SAMPLE TACOS');
    const noted = charge(a, '2026-12-11', 50, 'SAMPLE TACOS');
    const note = parseReceiptText(['SAMPLE TACOS', '12/11/2026', 'TOTAL 50.00', 'VISA 50.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00'].join('\n'));
    expect(note).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    const nr = receipt({ date: '2026-12-11', total: note.total, tender: note.tender, cardCharge: note.cardCharge, digits: note.cardLastFour });
    run();
    expect(matchOf(nr)?.t).toBe(noted);
    expect(evidenceOf(nr)).toBeUndefined();
    // A taxed CARD item with no readable total leaves nothing to match: the $5 charge is never linked and nothing is learned from it.
    const five = charge(a, '2026-12-14', 5, 'SAMPLE TACOS');
    const itemRow = parseReceiptText(['SAMPLE TACOS', '12/14/2026', 'CARD 5.00 N', 'BREAD 45.00 N', 'VISA ****1111'].join('\n'));
    expect(itemRow).toMatchObject({ cardCharge: null, cardLastFour: '1111' });
    const ir = receipt({ date: '2026-12-14', total: itemRow.total, tender: itemRow.tender, cardCharge: itemRow.cardCharge, digits: itemRow.cardLastFour });
    run();
    expect(matchOf(ir)?.t).not.toBe(five);
    expect(matchOf(ir)).toBeUndefined();
    expect(evidenceOf(ir)).toBeUndefined();
    // A fee printed after a card heading but before its wrapped amount keeps the card: the exact $50 charge links over $2 and $80 rivals, and 1111 trusted on another account refuses the other account's $50 charge.
    charge(a, '2026-12-12', 2, 'SAMPLE TACOS');
    charge(a, '2026-12-12', 80, 'SAMPLE TACOS');
    const headed = charge(a, '2026-12-12', 50, 'SAMPLE TACOS');
    const heading = parseReceiptText(['SAMPLE TACOS', '12/12/2026', 'TOTAL 80.00', 'VISA ****1111 (PAYMENT PROCESSING FEE 2.00)', 'AMOUNT 50.00'].join('\n'));
    expect(heading).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    const hd = receipt({ date: '2026-12-12', total: heading.total, tender: heading.tender, cardCharge: heading.cardCharge, digits: heading.cardLastFour });
    run();
    expect(matchOf(hd)?.t).toBe(headed);
    expect(evidenceOf(hd)).toMatchObject({ d: '1111' });
    const elsewhere = account('Sample Savings', '5599');
    charge(elsewhere, '2026-10-25', 50, 'SAMPLE TACOS');
    const hw = receipt({ date: '2026-10-25', total: heading.total, tender: heading.tender, cardCharge: heading.cardCharge, digits: heading.cardLastFour });
    run();
    expect(matchOf(hw)).toBeUndefined();
    expect(evidenceOf(hw)).toBeUndefined();
    // An unreadable Visa before a service-charge note keeps its heading: the exact $47 charge links over $2 and $90 rivals, the repeated gift mask after a zero due links nothing, and a holder over a wrapped unbranded card links the exact $50 charge.
    charge(a, '2026-11-20', 2, 'SAMPLE TACOS');
    charge(a, '2026-11-20', 90, 'SAMPLE TACOS');
    const bare = charge(a, '2026-11-20', 47, 'SAMPLE TACOS');
    const unreadable = parseReceiptText(['SAMPLE TACOS', '11/20/2026', 'TOTAL 90.00', 'VISA (SERVICE CHARGE 2.00)', 'AMOUNT 47.00'].join('\n'));
    expect(unreadable).toMatchObject({ total: 90, tender: 'card', cardCharge: 47, cardLastFour: null });
    const ur = receipt({ date: '2026-11-20', total: unreadable.total, tender: unreadable.tender, cardCharge: unreadable.cardCharge, digits: unreadable.cardLastFour });
    charge(a, '2026-11-12', 31, 'SAMPLE TACOS');
    const zero = parseReceiptText(['SAMPLE TACOS', '11/12/2026', 'TACO 31.00 N', 'GIFT CARD ****1234 31.00', 'TOTAL DUE 0.00', 'CARD ****1234 31.00'].join('\n'));
    const zr = receipt({ date: '2026-11-12', total: zero.total, tender: zero.tender, cardCharge: zero.cardCharge, digits: zero.cardLastFour });
    charge(a, '2026-11-05', 5, 'SAMPLE TACOS');
    const wrappedHolder = charge(a, '2026-11-05', 50, 'SAMPLE TACOS');
    const wh = parseReceiptText(['SAMPLE TACOS', '11/05/2026', 'BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'CARD ****1111', 'AMOUNT 50.00', 'TOTAL 50.00'].join('\n'));
    const whr = receipt({ date: '2026-11-05', total: wh.total, tender: wh.tender, cardCharge: wh.cardCharge, digits: wh.cardLastFour });
    run();
    expect(matchOf(ur)?.t).toBe(bare);
    expect(evidenceOf(ur)).toBeUndefined();
    expect(matchOf(zr)).toBeUndefined();
    expect(evidenceOf(zr)).toBeUndefined();
    expect(matchOf(whr)?.t).toBe(wrappedHolder);
    // A bare payment heading before a parenthesized fee note links the exact charge over fee and total rivals, a zero-due gift's bare card links nothing, and a gift payment with a holder footer teaches no digits.
    charge(a, '2026-11-26', 2, 'SAMPLE TACOS');
    charge(a, '2026-11-26', 91, 'SAMPLE TACOS');
    const paidBy = charge(a, '2026-11-26', 46, 'SAMPLE TACOS');
    const pb = parseReceiptText(['SAMPLE TACOS', '11/26/2026', 'TOTAL 91.00', 'PAID BY CARD (SERVICE CHARGE 2.00)', 'AMOUNT 46.00'].join('\n'));
    const pbr = receipt({ date: '2026-11-26', total: pb.total, tender: pb.tender, cardCharge: pb.cardCharge, digits: pb.cardLastFour });
    charge(a, '2026-11-24', 33, 'SAMPLE TACOS');
    const zb = parseReceiptText(['SAMPLE TACOS', '11/24/2026', 'TACO 33.00 N', 'GIFT CARD 33.00', 'TOTAL DUE 0.00', 'AMOUNT 33.00 CARD ****1234'].join('\n'));
    const zbr = receipt({ date: '2026-11-24', total: zb.total, tender: zb.tender, cardCharge: zb.cardCharge, digits: zb.cardLastFour });
    charge(a, '2026-11-22', 34, 'SAMPLE TACOS');
    const gf = parseReceiptText(['SAMPLE TACOS', '11/22/2026', 'TOTAL 34.00', 'PAID BY GIFT CARD ****1234 34.00 (CARD HOLDER COPY)'].join('\n'));
    const gfr = receipt({ date: '2026-11-22', total: gf.total, tender: gf.tender, cardCharge: gf.cardCharge, digits: gf.cardLastFour });
    run();
    expect(matchOf(pbr)?.t).toBe(paidBy);
    expect(evidenceOf(pbr)).toBeUndefined();
    expect(matchOf(zbr)).toBeUndefined();
    expect(evidenceOf(zbr)).toBeUndefined();
    expect(matchOf(gfr)).toBeUndefined();
    expect(evidenceOf(gfr)).toBeUndefined();
    // A price after a closed fee note and a gift's first-seen mask or wrapped price link only the exact bank charge, or none, and teach nothing for the gift; a gift with a first card detail beside a real Visa links the exact $50 charge and teaches 1111.
    charge(a, '2026-11-14', 3, 'SAMPLE TACOS');
    charge(a, '2026-11-14', 83, 'SAMPLE TACOS');
    const closed = charge(a, '2026-11-14', 53, 'SAMPLE TACOS');
    const cl = parseReceiptText(['SAMPLE TACOS', '11/14/2026', 'TOTAL 83.00', 'VISA ****1111 (3.00 SERVICE CHARGE INCLUDED) 53.00'].join('\n'));
    const clr = receipt({ date: '2026-11-14', total: cl.total, tender: cl.tender, cardCharge: cl.cardCharge, digits: cl.cardLastFour });
    const gifts = [['2026-11-16', 36, ['TACO 36.00 N', 'GIFT CARD 36.00', 'TOTAL DUE 0.00', 'CARD ****1234 36.00']], ['2026-11-18', 37, ['TACO 37.00 N', 'GIFT CARD', 'AMOUNT 37.00', 'TOTAL DUE 0.00', 'AMOUNT 37.00 CARD ****1234']]] as const;
    const giftReceipts = gifts.map(([date, amount, rows]) => {
      charge(a, date, amount, 'SAMPLE TACOS');
      const g = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n'));
      return receipt({ date, total: g.total, tender: g.tender, cardCharge: g.cardCharge, digits: g.cardLastFour });
    });
    charge(a, '2026-11-08', 30, 'SAMPLE TACOS');
    const mixedCharge = charge(a, '2026-11-08', 54, 'SAMPLE TACOS');
    const mixed = parseReceiptText(['SAMPLE TACOS', '11/08/2026', 'TACO 84.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'PAID BY VISA ****1111 54.00', 'TOTAL 84.00'].join('\n'));
    const mx = receipt({ date: '2026-11-08', total: mixed.total, tender: mixed.tender, cardCharge: mixed.cardCharge, digits: mixed.cardLastFour });
    run();
    expect(matchOf(clr)?.t).toBe(closed);
    for (const r of giftReceipts) { expect(matchOf(r)).toBeUndefined(); expect(evidenceOf(r)).toBeUndefined(); }
    expect(matchOf(mx)?.t).toBe(mixedCharge);
    expect(evidenceOf(mx)).toMatchObject({ d: '1111' });
    // A purchased gift card holder before an opening AMOUNT DUE keeps both purchases, and the separate Visa after it links the exact $50 charge, never the $5 one.
    charge(a, '2026-12-17', 5, 'SAMPLE TACOS');
    const holder = charge(a, '2026-12-17', 50, 'SAMPLE TACOS');
    const held = parseReceiptText(['SAMPLE TACOS', '12/17/2026', 'BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'VISA ****1111 50.00'].join('\n'));
    expect(held.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    const hr = receipt({ date: '2026-12-17', total: held.total, tender: held.tender, cardCharge: held.cardCharge, digits: held.cardLastFour });
    run();
    expect(matchOf(hr)?.t).toBe(holder);
    // A gift payment, its authorization line and its card detail before a closing TOTAL DUE leave only the taco as an item and match no bank charge.
    charge(a, '2026-12-08', 30, 'SAMPLE TACOS');
    const closing = parseReceiptText(['SAMPLE TACOS', '12/08/2026', 'TACO 30.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'TOTAL DUE 0.00'].join('\n'));
    expect(closing).toMatchObject({ total: null, tender: 'other', cardCharge: null, cardLastFour: null });
    expect(closing.items.map((i) => i.description)).toEqual(['TACO']);
    const c = receipt({ date: '2026-12-08', total: closing.total, tender: closing.tender, cardCharge: closing.cardCharge, digits: closing.cardLastFour });
    run();
    expect(matchOf(c)).toBeUndefined();
    expect(evidenceOf(c)).toBeUndefined();
    // A mask after a note closed behind the price, a rewards account beside a reprinted bill and a store-credit balance footer all leave the Visa payment's own amount and digits; a Visa then a second card after a gift and a zero due is two bank payments and links nothing.
    const slip = (date: string, rows: string[]) => {
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n'));
      return { parsed, id: receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour }) };
    };
    charge(a, '2026-11-28', 87, 'SAMPLE TACOS');
    const afterNote = charge(a, '2026-11-28', 57, 'SAMPLE TACOS');
    const an = slip('2026-11-28', ['TOTAL 87.00', 'VISA 57.00 (SERVICE CHARGE 2.00) ****1111']);
    charge(a, '2026-11-30', 61, 'SAMPLE TACOS');
    const two = slip('2026-11-30', ['TOTAL 92.00', 'VISA ****1111 61.00 (SERVICE CHARGE 2.00) MASTERCARD ****2222 31.00']);
    const rewardsCharge = charge(a, '2026-12-02', 63, 'SAMPLE TACOS');
    const rw = slip('2026-12-02', ['TOTAL 63.00', 'VISA 63.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'TOTAL DUE 0.00', 'AMOUNT 63.00']);
    charge(a, '2026-12-04', 18, 'SAMPLE TACOS');
    const balanceCharge = charge(a, '2026-12-04', 65, 'SAMPLE TACOS');
    const bf = slip('2026-12-04', ['TOTAL 65.00', 'PAID BY VISA ****1111 65.00 (STORE CREDIT BALANCE 18.00)']);
    charge(a, '2026-12-06', 30, 'SAMPLE TACOS');
    const gv = slip('2026-12-06', ['TACO 100.00 N', 'GIFT CARD 20.00', 'VISA ****1111 30.00', 'TOTAL DUE 0.00', 'CARD ****2222 50.00']);
    expect(an.parsed).toMatchObject({ cardCharge: 57, cardLastFour: '1111' });
    expect(two.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(rw.parsed).toMatchObject({ cardCharge: 63, cardLastFour: null });
    expect(bf.parsed).toMatchObject({ cardCharge: 65, cardLastFour: '1111' });
    expect(gv.parsed).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(gv.parsed.items.map((i) => i.description)).toEqual(['TACO']);
    run();
    expect(matchOf(an.id)?.t).toBe(afterNote);
    expect(matchOf(rw.id)?.t).toBe(rewardsCharge);
    expect(evidenceOf(rw.id)).toBeUndefined();
    expect(matchOf(bf.id)?.t).toBe(balanceCharge);
    for (const none of [two.id, gv.id]) { expect(matchOf(none)).toBeUndefined(); expect(evidenceOf(none)).toBeUndefined(); }
  });

  it('keeps a printed payment when a closing balance follows it, with no purchase total invented from the partial payment', () => {
    // LEDG-41: the particular card's printed payment, with the purchase total read apart from it; a due row after the payments closes the bill.
    const a = account('Sample Checking');
    const cases: [string[], number][] = [
      [['TACO 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 0.00'], 30],
      [['TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 30.00'], 80],
      [['TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL DUE 0.00'], 80],
      [['TACO 50.00 N', 'PAID BY VISA ****1111', 'AMOUNT 50.00', 'BALANCE DUE 0.00'], 30],
      [['TACO 50.00 N', 'CARD ****1111', 'AMOUNT 50.00', 'BALANCE DUE 0.00'], 30],
      [['TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'VISA SERVICE CHARGE 2.00', 'BALANCE DUE 30.00'], 80],
      [['TACO 80.00 N', 'PAID BY GIFT CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00'], 30],
      [['TACO 80.00 N', 'PAID BY STORE CREDIT 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00'], 80],
      [['TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 30.00', 'VISA SERVICE CHARGE 2.00'], 80],
    ];
    for (const [i, [rows, rivalAmount]] of cases.entries()) {
      const date = new Date(Date.UTC(2026, 10, 2 + i * 7)).toISOString().slice(0, 10);
      charge(a, date, rivalAmount, 'SAMPLE TACOS');
      const paid = charge(a, date, 50, 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`, ...rows].join('\n'));
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
      expect(parsed.total).toBeNull();
      const r = receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(1);
      expect(matchOf(r)?.t).toBe(paid);
    }
  });

  it('leaves bank payments on both sides of a due row, and a credit beside an unreadable debit, for a person', () => {
    // LEDG-41: only one clear match attaches; two payments that cannot be assigned stay manual, with nothing learned.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    charge(a, '2026-12-19', 30, 'SAMPLE TACOS');
    charge(a, '2026-12-19', 80, 'SAMPLE TACOS');
    for (const rows of [
      ['TACO 80.00 N', 'PAID BY VISA ****1111 30.00', 'AMOUNT DUE 50.00', 'PAID BY MASTERCARD ****2222 50.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'CREDIT CARD ****1111 50.00 DEBIT CARD 30.00 SERVICE CHARGE 2.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'PAID BY VISA ****1111 50.00 PAYMENT BY CARD 30.00 SERVICE CHARGE 2.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SERVICE CHARGE 2.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'PAID BY VISA ****1111 50.00 PAYMENT WITH CARD 30.00 SERVICE CHARGE 2.00'],
      ['TACO 80.00 N', 'CARD ****1111', 'AMOUNT 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****2222 50.00'],
      ['TACO 80.00 N', 'ENDING IN 1111', 'AMOUNT 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****2222 50.00'],
      ['TACO 80.00 N', 'PAID BY CARD 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00'],
      ['TACO 80.00 N', 'CARD 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00'],
      ['TACO 80.00 N', 'VISA ****1111 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00'],
      ['TACO 80.00 N', 'PAID BY GIFT CARD 30.00', 'PAID BY VISA ****1111', 'TOTAL 80.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 2.00 SURCHARGE'],
      ['TACO 80.00 N', 'CARD ****1111', 'AMOUNT 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 MASTERCARD 30.00 SURCHARGE WAIVED'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SURCHARGE WAIVED'],
      ['TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SURCHARGE: WAIVED'],
      ['TOTAL 80.00', 'VISA ****1111 50.00', 'AUTH:', 'CARD ****2222 30.00'],
      ['TACO 80.00 N', 'CARD 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00'],
    ]) {
      const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', ...rows].join('\n'));
      expect(parsed).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
      const r = receipt({ date: '2026-12-19', total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(0);
      expect(matchOf(r)).toBeUndefined();
      expect(evidenceOf(r)).toBeUndefined();
    }
  });

  it('never reads a spending line as card digits, and keeps a gift payment with a branded continuation before the final total out of the bank match', () => {
    // LEDG-49: only the actual card's digits are a clue; LEDG-41: a gift payment is not a bank charge.
    const a = account('Sample Checking');
    const paid = charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    const spending = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TOTAL 50.00', 'PAID BY VISA 50.00', 'YTD SPENDING: 1111'].join('\n'));
    expect(spending).toMatchObject({ cardCharge: 50, cardLastFour: null });
    const s = receipt({ date: '2026-12-19', total: spending.total, tender: spending.tender, cardCharge: spending.cardCharge, digits: spending.cardLastFour });
    expect(run().matched).toBe(1);
    expect(matchOf(s)?.t).toBe(paid);
    expect(evidenceOf(s)).toBeUndefined();
    const gift = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'GIFT CARD ****1234 80.00', 'AMOUNT 80.00 VISA ****1234', 'TOTAL 80.00'].join('\n'));
    expect(gift).toMatchObject({ total: 80, tender: 'other', cardCharge: null, cardLastFour: null });
    charge(a, '2026-12-19', 80, 'SAMPLE TACOS');
    const g = receipt({ date: '2026-12-19', total: gift.total, tender: gift.tender, cardCharge: gift.cardCharge, digits: gift.cardLastFour });
    run();
    expect(matchOf(g)).toBeUndefined();
    expect(evidenceOf(g)).toBeUndefined();
    // The unpriced gift heading and a gift-only slip with its card detail pay no bank charge either, even with a same-store charge of the same amount posted.
    for (const [i, [rows, amount]] of ([[['GIFT CARD', 'CARD ****1234', 'AMOUNT 80.00 VISA ****1234', 'TOTAL 80.00'], 80], [['GIFT CARD 30.00', 'CARD 30.00', 'TOTAL 30.00'], 30], [['GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'TOTAL 30.00'], 30], [['GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'TOTAL 30.00'], 30], [['GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'TOTAL 30.00'], 30]] as [string[], number][]).entries()) {
      const date = new Date(Date.UTC(2026, 10, 2 + i * 7)).toISOString().slice(0, 10);
      charge(a, date, amount, 'SAMPLE TACOS');
      const slip = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`, `TACO ${amount}.00 N`, ...rows].join('\n'));
      expect(slip).toMatchObject({ total: amount, tender: 'other', cardCharge: null, cardLastFour: null });
      const x = receipt({ date, total: slip.total, tender: slip.tender, cardCharge: slip.cardCharge, digits: slip.cardLastFour });
      run();
      expect(matchOf(x)).toBeUndefined();
      expect(evidenceOf(x)).toBeUndefined();
    }
  });

  it('reads a rewards number as no card, and a trusted ENDING: card as the exact link', () => {
    // LEDG-49: only the actual card's digits support, block or teach a match.
    const a = account('Sample Visa', '1111');
    const paid = charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    const ending = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'TOTAL 80.00', 'ENDING: 1111', 'AMOUNT 50.00'].join('\n'));
    const e = receipt({ date: '2026-12-19', total: 80, tender: ending.tender, cardCharge: ending.cardCharge, digits: ending.cardLastFour });
    expect(run().matched).toBe(1);
    expect(matchOf(e)?.t).toBe(paid);
    expect(evidenceOf(e)).toMatchObject({ a, d: '1111' });
    const b = account('Sample Checking', '4416');
    const other = charge(b, '2026-12-26', 50, 'SAMPLE TACOS');
    const before = parseReceiptText(['SAMPLE TACOS', '12/26/2026', 'REWARDS ACCOUNT ENDING: 2222', 'TACO 50.00 N', 'TOTAL 50.00', 'VISA ****1111 50.00'].join('\n'));
    expect(before).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    const after = parseReceiptText(['SAMPLE TACOS', '12/26/2026', 'TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'REWARDS ACCOUNT ENDING: 2222'].join('\n'));
    expect(after).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    const r = receipt({ date: '2026-12-26', total: 50, tender: after.tender, cardCharge: after.cardCharge, digits: after.cardLastFour });
    run();
    expect(matchOf(r)?.t).toBe(other);
    expect(evidenceOf(r)).toBeUndefined();
    account('Sample Rewards Card', '2222');
    // An internal colon and a label wrapped onto the next row are the same rewards number, so each links its exact charge and teaches nothing.
    for (const [i, rows] of [['REWARDS ACCOUNT: ENDING IN 2222'], ['REWARDS ACCOUNT:', 'ENDING IN 2222'], ['AUTH 418273 REWARDS ACCOUNT:', 'ENDING IN 2222'], ['REWARDS:', 'ACCOUNT ENDING IN 2222']].entries()) {
      const date = new Date(Date.UTC(2026, 11, 1 + i * 3)).toISOString().slice(0, 10);
      const wanted = charge(b, date, 50, 'SAMPLE TACOS');
      const slip = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)}`, 'TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', ...rows].join('\n'));
      expect(slip).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
      const x = receipt({ date, total: 50, tender: slip.tender, cardCharge: slip.cardCharge, digits: slip.cardLastFour });
      run();
      expect(matchOf(x)?.t).toBe(wanted);
      expect(evidenceOf(x)).toBeUndefined();
    }
  });

  for (const [date, small, big, card] of [['2026-12-12', 6, 51, 'CARD ****1111 51.00'], ['2026-12-14', 7, 52, 'VISA ****1111 52.00']] as const) {
    it(`links the exact charge for a purchased gift card holder before an opening due (${card})`, () => {
      // LEDG-41: items are purchases and the actual card's amount links one clear charge, branded or not.
      const a = account('Sample Checking');
      charge(a, date, small, 'SAMPLE TACOS');
      const exact = charge(a, date, big, 'SAMPLE TACOS');
      const held = parseReceiptText(['SAMPLE TACOS', `12/${date.slice(8)}/2026`, 'BREAD 45.00 N', `GIFT CARD HOLDER ${small}.00`, `AMOUNT DUE ${big}.00`, card].join('\n'));
      // No total is stored, so only the card's own amount can tell the exact charge from the holder's price.
      const r = receipt({ date, total: null, tender: held.tender, cardCharge: held.cardCharge, digits: held.cardLastFour });
      run();
      expect(matchOf(r)?.t).toBe(exact);
      expect(held).toMatchObject({ tender: 'card', cardCharge: big, cardLastFour: '1111' });
    });
    it(`stores both purchases for a gift card holder before an opening due (${card})`, () => {
      const held = parseReceiptText(['SAMPLE TACOS', `12/${date.slice(8)}/2026`, 'BREAD 45.00 N', `GIFT CARD HOLDER ${small}.00`, `AMOUNT DUE ${big}.00`, card].join('\n'));
      expect(held.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    });
  }

  it('keeps a fee note, rewards number, gift or balance note out of the card, and links only the one clear bank payment', () => {
    // LEDG-41: the actual card's amount, one clear bank payment; LEDG-49: only that card's digits support, block or teach a match.
    const visa = account('Sample Visa', '1111');
    const checking = account('Sample Checking', '4416');
    account('Sample Rewards Card', '2222');
    const slip = (date: string, rows: string[]) => {
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n'));
      return { parsed, id: receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour }) };
    };
    // A mask inside a closed fee note is the fee's: the slip has no digits and links the checking charge; a mask after the note is the payment's, so it refuses the account that does not hold 1111 and links the one that does.
    const noteCharge = charge(checking, '2026-12-01', 50, 'SAMPLE TACOS');
    const inNote = slip('2026-12-01', ['TOTAL 50.00', 'VISA 50.00 (CARD ****2222 SERVICE CHARGE 2.00)']);
    charge(checking, '2026-12-04', 57, 'SAMPLE TACOS');
    const afterNoteWrong = slip('2026-12-04', ['TOTAL 57.00', 'VISA 57.00 (SERVICE CHARGE 2.00) ****1111']);
    const afterNoteRight = slip('2026-12-08', ['TOTAL 59.00', 'VISA 59.00 (SERVICE CHARGE 2.00) ****1111']);
    const rightCharge = charge(visa, '2026-12-08', 59, 'SAMPLE TACOS');
    // A rewards account beside a reprinted amount or before a zero balance is no card; a separate CARD with its own AMOUNT below an authorization line is another payment and leaves the slip for a person.
    const repeatedCharge = charge(checking, '2026-12-10', 52, 'SAMPLE TACOS');
    const repeated = slip('2026-12-10', ['TOTAL 52.00', 'VISA 52.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 52.00']);
    const fuelCharge = charge(checking, '2026-12-12', 44, 'SAMPLE TACOS');
    const fuel = slip('2026-12-12', ['TOTAL 44.00', 'VISA 44.00', 'FUEL SAVER:', 'ACCOUNT ENDING IN 2222', 'AMOUNT DUE 0.00']);
    charge(visa, '2026-12-14', 53, 'SAMPLE TACOS');
    const separate = slip('2026-12-14', ['TOTAL 83.00', 'VISA ****1111 53.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273', 'AMOUNT 30.00']);
    // A gift's own detail stays with it, but a distinct priced mask after the zero is a second bank payment and a purchased gift card before another item stays an item.
    charge(visa, '2026-12-15', 30, 'SAMPLE TACOS');
    const closedGift = slip('2026-12-15', ['TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234 20.00', 'CARD ****2222 50.00']);
    const purchasedCharge = charge(visa, '2026-12-16', 47, 'SAMPLE TACOS');
    const purchased = slip('2026-12-16', ['GIFT CARD 20.00', 'TACO 27.00 N', 'VISA ****1111 47.00', 'TOTAL DUE 0.00']);
    // A balance note ends at its own text: a tender after it stays, and one before the price is cut as well.
    charge(visa, '2026-12-17', 51, 'SAMPLE TACOS');
    const laterTender = slip('2026-12-17', ['TOTAL 81.00', 'VISA ****1111 51.00 GIFT CARD BALANCE 18.00 MASTERCARD ****2222 30.00']);
    const earlierCharge = charge(visa, '2026-12-18', 46, 'SAMPLE TACOS');
    const earlier = slip('2026-12-18', ['TOTAL 46.00', 'PAID BY VISA (STORE CREDIT BALANCE 18.00) ****1111 46.00']);
    // A mask nested in the note goes with it, a card behind another wrapped CARD heading stays a second payment even at an equal price, and authorization text between a payment and its rewards account changes nothing.
    const nestedCharge = charge(checking, '2026-12-02', 48, 'SAMPLE TACOS');
    const nested = slip('2026-12-02', ['TOTAL 48.00', 'VISA 48.00 (CARD (****2222) SERVICE CHARGE 2.00)']);
    charge(visa, '2026-12-03', 54, 'SAMPLE TACOS');
    const equalCard = slip('2026-12-03', ['TOTAL 108.00', 'VISA ****1111 54.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273', 'AMOUNT 54.00']);
    const authCharge = charge(checking, '2026-12-05', 55, 'SAMPLE TACOS');
    const authFirst = slip('2026-12-05', ['TOTAL 55.00', 'VISA 55.00', 'AUTH: 418273', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 55.00']);
    // A gift's wrapped or repriced neighbour is another bank payment, whatever the mask; a purchase named CHARGE and payment status text change which rows are items, not the payment.
    charge(visa, '2026-12-19', 31, 'SAMPLE TACOS');
    const wrappedAfterGift = slip('2026-12-19', ['TACO 100.00 N', 'VISA ****1111 31.00', 'GIFT CARD ****1234 19.00', 'TOTAL DUE 0.00', 'CARD ****2222', 'AMOUNT 50.00']);
    charge(visa, '2026-12-13', 32, 'SAMPLE TACOS');
    const repricedAfterGift = slip('2026-12-13', ['TACO 100.00 N', 'VISA ****1111 32.00', 'GIFT CARD ****1234 18.00', 'TOTAL DUE 0.00', 'CARD ****1234 50.00']);
    const cableCharge = charge(visa, '2026-12-19', 49, 'SAMPLE TACOS');
    const cable = slip('2026-12-19', ['GIFT CARD 20.00', 'CHARGE CABLE 29.00 N', 'VISA ****1111 49.00', 'TOTAL DUE 0.00']);
    const approvedCharge = charge(visa, '2026-12-11', 56, 'SAMPLE TACOS');
    const approved = slip('2026-12-11', ['TACO 86.00 N', 'GIFT CARD 30.00', 'VISA ****1111 56.00', 'APPROVED', 'TOTAL DUE 0.00']);
    // A balance note takes its own parenthesized mask, and one right after a payment heading leaves the wrapped price to that card.
    const maskNoteCharge = charge(checking, '2026-12-06', 68, 'SAMPLE TACOS');
    const maskNote = slip('2026-12-06', ['TOTAL 68.00', 'VISA 68.00 GIFT CARD BALANCE 18.00 (****2222)']);
    const wrappedNoteCharge = charge(checking, '2026-12-07', 66, 'SAMPLE TACOS');
    const wrappedNote = slip('2026-12-07', ['TOTAL 66.00', 'PAID BY VISA (STORE CREDIT BALANCE 18.00)', 'AMOUNT 66.00']);
    // An unfinished note, a status word beside the authorization, an unprefixed balance note and a nested balance mask keep the payment's own amount and digits; a same-card detail after a closing zero stays with its Visa; an unmarked purchase named like a payment stays an item.
    const openCharge = charge(checking, '2026-12-09', 61, 'SAMPLE TACOS');
    const openNote = slip('2026-12-09', ['TOTAL 61.00', 'VISA 61.00 (CARD (****2222) SERVICE CHARGE 2.00']);
    const statusCharge = charge(checking, '2026-12-10', 62, 'SAMPLE TACOS');
    const status = slip('2026-12-10', ['TOTAL 62.00', 'VISA 62.00', 'AUTH: 418273 APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 62.00']);
    charge(visa, '2026-12-11', 63, 'SAMPLE TACOS');
    const statusCard = slip('2026-12-11', ['TOTAL 126.00', 'VISA ****1111 63.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273 APPROVED', 'AMOUNT 63.00']);
    const bareCableCharge = charge(visa, '2026-12-14', 66, 'SAMPLE TACOS');
    const bareCable = slip('2026-12-14', ['GIFT CARD 20.00', 'CHARGE CABLE 46.00', 'VISA ****1111 66.00', 'TOTAL DUE 0.00']);
    const unprefixedCharge = charge(visa, '2026-12-15', 67, 'SAMPLE TACOS');
    const unprefixed = slip('2026-12-15', ['TOTAL 90.00', 'VISA ****1111 (STORE CREDIT BALANCE 18.00)', 'AMOUNT 67.00']);
    const nestedBalanceCharge = charge(checking, '2026-12-16', 69, 'SAMPLE TACOS');
    const nestedBalance = slip('2026-12-16', ['TOTAL 69.00', 'VISA 69.00 (GIFT CARD BALANCE 18.00 (USD) ****2222)']);
    expect(openNote.parsed).toMatchObject({ cardCharge: 61, cardLastFour: null });
    expect(status.parsed).toMatchObject({ cardCharge: 62, cardLastFour: null });
    expect(statusCard.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(bareCable.parsed.items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE CABLE']);
    expect(unprefixed.parsed).toMatchObject({ cardCharge: 67, cardLastFour: '1111' });
    expect(nestedBalance.parsed).toMatchObject({ cardCharge: 69, cardLastFour: null });
    expect(nested.parsed).toMatchObject({ cardCharge: 48, cardLastFour: null });
    expect(equalCard.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(authFirst.parsed).toMatchObject({ cardCharge: 55, cardLastFour: null });
    expect(wrappedAfterGift.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(repricedAfterGift.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(cable.parsed.items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE CABLE']);
    expect(approved.parsed.items.map((i) => i.description)).toEqual(['TACO']);
    expect(maskNote.parsed).toMatchObject({ cardCharge: 68, cardLastFour: null });
    expect(wrappedNote.parsed).toMatchObject({ tender: 'card', cardCharge: 66, cardLastFour: null });
    expect(inNote.parsed).toMatchObject({ cardCharge: 50, cardLastFour: null });
    expect(afterNoteWrong.parsed).toMatchObject({ cardCharge: 57, cardLastFour: '1111' });
    expect(repeated.parsed).toMatchObject({ cardCharge: 52, cardLastFour: null });
    expect(fuel.parsed).toMatchObject({ cardCharge: 44, cardLastFour: null });
    expect(separate.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(closedGift.parsed).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(purchased.parsed.items.map((i) => i.description)).toEqual(['GIFT CARD', 'TACO']);
    expect(laterTender.parsed).toMatchObject({ tender: 'split', cardCharge: null });
    expect(earlier.parsed).toMatchObject({ tender: 'card', cardCharge: 46, cardLastFour: '1111' });
    run();
    expect(matchOf(inNote.id)?.t).toBe(noteCharge);
    expect(evidenceOf(inNote.id)).toBeUndefined();
    expect(matchOf(afterNoteWrong.id)).toBeUndefined();
    expect(evidenceOf(afterNoteWrong.id)).toBeUndefined();
    expect(matchOf(afterNoteRight.id)?.t).toBe(rightCharge);
    expect(evidenceOf(afterNoteRight.id)).toMatchObject({ a: visa, d: '1111' });
    expect(matchOf(openNote.id)?.t).toBe(openCharge);
    expect(evidenceOf(openNote.id)).toBeUndefined();
    expect(matchOf(status.id)?.t).toBe(statusCharge);
    expect(evidenceOf(status.id)).toBeUndefined();
    expect(matchOf(statusCard.id)).toBeUndefined();
    expect(evidenceOf(statusCard.id)).toBeUndefined();
    expect(matchOf(bareCable.id)?.t).toBe(bareCableCharge);
    expect(matchOf(unprefixed.id)?.t).toBe(unprefixedCharge);
    expect(evidenceOf(unprefixed.id)).toMatchObject({ a: visa, d: '1111' });
    expect(matchOf(nestedBalance.id)?.t).toBe(nestedBalanceCharge);
    expect(evidenceOf(nestedBalance.id)).toBeUndefined();
    expect(matchOf(nested.id)?.t).toBe(nestedCharge);
    expect(evidenceOf(nested.id)).toBeUndefined();
    expect(matchOf(authFirst.id)?.t).toBe(authCharge);
    expect(evidenceOf(authFirst.id)).toBeUndefined();
    expect(matchOf(cable.id)?.t).toBe(cableCharge);
    expect(matchOf(approved.id)?.t).toBe(approvedCharge);
    expect(matchOf(maskNote.id)?.t).toBe(maskNoteCharge);
    expect(matchOf(wrappedNote.id)?.t).toBe(wrappedNoteCharge);
    expect(matchOf(repeated.id)?.t).toBe(repeatedCharge);
    expect(evidenceOf(repeated.id)).toBeUndefined();
    expect(matchOf(fuel.id)?.t).toBe(fuelCharge);
    expect(evidenceOf(fuel.id)).toBeUndefined();
    for (const none of [separate.id, closedGift.id, laterTender.id, equalCard.id, wrappedAfterGift.id, repricedAfterGift.id]) { expect(matchOf(none)).toBeUndefined(); expect(evidenceOf(none)).toBeUndefined(); }
    expect(matchOf(purchased.id)?.t).toBe(purchasedCharge);
    expect(matchOf(earlier.id)?.t).toBe(earlierCharge);
  });

  it('keeps authorization text, cash, a gift balance and a purchased item named like a payment out of who paid what, so only the one clear bank payment links', () => {
    // LEDG-41: the actual card's amount, one clear bank payment, items are purchases; LEDG-49: only that card's digits support, block or teach a match.
    // The link and refusal checks run before any parsed field is read, so removing a guard fails on the charge it wrongly links.
    const visa = account('Sample Visa', '1111');
    const checking = account('Sample Checking', '4416');
    account('Sample Rewards Card', '2222');
    const slip = (date: string, rows: string[]) => {
      const parsed = parseReceiptText(['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n'));
      return { parsed, id: receipt({ date, total: parsed.total, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour, brand: parsed.cardBrand }) };
    };
    // A second bank payment hidden by authorization or fee text in a gift's heading, by cash before a separately priced CARD row, or by cash on the same row leaves the slip for a person; the eligible charge stays unlinked and teaches nothing.
    charge(visa, '2026-12-12', 36, 'SAMPLE TACOS');
    const sameHeading = slip('2026-12-12', ['TACO 100.00 N', 'VISA ****1111 36.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AMOUNT 44.00']);
    charge(visa, '2026-12-17', 71, 'SAMPLE TACOS');
    const authGift = slip('2026-12-17', ['TACO 100.00 N', 'VISA ****1111 71.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AUTH: 418273 APPROVED', 'AMOUNT 44.00']);
    charge(visa, '2026-12-16', 37, 'SAMPLE TACOS');
    const feeGift = slip('2026-12-16', ['TACO 100.00 N', 'VISA ****1111 37.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'SERVICE FEE 2.00', 'AMOUNT 43.00']);
    charge(visa, '2026-12-18', 72, 'SAMPLE TACOS');
    const cashThenCard = slip('2026-12-18', ['TACO 100.00 N', 'VISA ****1111 72.00', 'CASH 20.00', 'TOTAL DUE 0.00', 'CARD 50.00']);
    charge(visa, '2026-12-19', 30, 'SAMPLE TACOS');
    const sameRowCash = slip('2026-12-19', ['TOTAL 104.00', 'VISA ****1111 74.00 CASH 30.00']);
    // A closing zero then the same card's detail is still one payment; a branded or card-typed authorization row, an introduced or bare "IS" balance note and a numbered purchase change nothing about the one payment or its items.
    const continuedCharge = charge(visa, '2026-12-13', 65, 'SAMPLE TACOS');
    const continued = slip('2026-12-13', ['TACO 65.00 N', 'VISA ****1111 65.00', 'TOTAL DUE 0.00', 'ENDING IN 1111']);
    const brandedCharge = charge(checking, '2026-12-17', 73, 'SAMPLE TACOS');
    const branded = slip('2026-12-17', ['TOTAL 73.00', 'VISA 73.00', 'AUTH: 418273 VISA APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 73.00']);
    const creditCharge = charge(checking, '2026-12-16', 75, 'SAMPLE TACOS');
    const credit = slip('2026-12-16', ['TOTAL 75.00', 'VISA 75.00', 'AUTH: 418273 VISA CREDIT APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 75.00']);
    const numberedCharge = charge(visa, '2026-12-18', 149, 'SAMPLE TACOS');
    const numbered = slip('2026-12-18', ['GIFT CARD 20.00', 'CHARGE 6 SPEAKER 129.00', 'VISA ****1111 149.00', 'TOTAL DUE 0.00']);
    const introducedCharge = charge(checking, '2026-12-19', 74, 'SAMPLE TACOS');
    const introduced = slip('2026-12-19', ['TOTAL 74.00', 'VISA 74.00 (YOUR GIFT CARD BALANCE 18.00 (USD) ****2222)']);
    charge(visa, '2026-12-20', 18, 'SAMPLE TACOS');
    const balanceIsCharge = charge(visa, '2026-12-20', 76, 'SAMPLE TACOS');
    const balanceIs = slip('2026-12-20', ['TOTAL 76.00', 'VISA ****1111 76.00 YOUR GIFT CARD BALANCE IS $18.00']);
    // A fee note changes neither the same-row cash refusal nor what is learned; cash back is change, so the card's printed $84 links and the $10 on the same Visa does not.
    charge(visa, '2026-12-14', 77, 'SAMPLE TACOS');
    const feeCash = slip('2026-12-14', ['TOTAL 109.00', 'VISA ****1111 77.00 CASH 30.00 SERVICE CHARGE 2.00']);
    charge(visa, '2026-12-15', 10, 'SAMPLE TACOS');
    const cashBackCharge = charge(visa, '2026-12-15', 84, 'SAMPLE TACOS');
    const cashBack = slip('2026-12-15', ['TOTAL 84.00', 'DEBIT ****1111 84.00 CASH BACK 10.00']);
    // An authorization status row lends no brand: two same-store, same-day, same-amount charges stay a tie when the only Visa word is in the status row.
    const visaB = account('Sample Visa B', '4417');
    const other = account('Sample Other', '5522');
    charge(visaB, '2026-12-13', 21, 'SAMPLE TACOS');
    charge(other, '2026-12-13', 21, 'SAMPLE TACOS');
    db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, brand, how) VALUES (?, ?, '4417', 'VISA', 'picked')").run(receipt({ digits: '4417', state: 'aside' }), visaB);
    const statusOnly = slip('2026-12-13', ['TACO 21.00 N', 'TOTAL 21.00', 'AUTH: 418273 VISA CREDIT APPROVED']);
    run();
    for (const none of [sameHeading.id, authGift.id, feeGift.id, cashThenCard.id, sameRowCash.id, feeCash.id, statusOnly.id]) { expect(matchOf(none)).toBeUndefined(); expect(evidenceOf(none)).toBeUndefined(); }
    expect(matchOf(continued.id)?.t).toBe(continuedCharge);
    expect(evidenceOf(continued.id)).toMatchObject({ a: visa, d: '1111' });
    expect(matchOf(branded.id)?.t).toBe(brandedCharge);
    expect(evidenceOf(branded.id)).toBeUndefined();
    expect(matchOf(credit.id)?.t).toBe(creditCharge);
    expect(evidenceOf(credit.id)).toBeUndefined();
    expect(matchOf(numbered.id)?.t).toBe(numberedCharge);
    expect(evidenceOf(numbered.id)).toMatchObject({ a: visa, d: '1111' });
    expect(matchOf(introduced.id)?.t).toBe(introducedCharge);
    expect(evidenceOf(introduced.id)).toBeUndefined();
    expect(matchOf(cashBack.id)?.t).toBe(cashBackCharge);
    expect(evidenceOf(cashBack.id)).toMatchObject({ a: visa, d: '1111' });
    expect(matchOf(balanceIs.id)?.t).toBe(balanceIsCharge);
    expect(evidenceOf(balanceIs.id)).toMatchObject({ a: visa, d: '1111' });
    for (const split of [sameHeading, authGift, feeGift, cashThenCard, sameRowCash, feeCash]) expect(split.parsed).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(continued.parsed).toMatchObject({ tender: 'card', cardCharge: 65, cardLastFour: '1111' });
    expect(branded.parsed).toMatchObject({ cardCharge: 73, cardLastFour: null });
    expect(credit.parsed).toMatchObject({ tender: 'card', cardCharge: 75, cardLastFour: null });
    expect(numbered.parsed).toMatchObject({ cardCharge: 149, cardLastFour: '1111' });
    expect(numbered.parsed.items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE 6 SPEAKER']);
    expect(introduced.parsed).toMatchObject({ cardCharge: 74, cardLastFour: null });
    expect(balanceIs.parsed).toMatchObject({ cardCharge: 76, cardLastFour: '1111' });
    expect(cashBack.parsed).toMatchObject({ tender: 'card', cardCharge: 84, cardLastFour: '1111' });
    expect(statusOnly.parsed).toMatchObject({ tender: null, cardBrand: null });
  });

  it('attaches by itself only for one recognized card payment: a slip with no payment or two priced payments waits for a pick, and a plain card and a phone wallet still attach', () => {
    // LEDG-69 (captain's freeze): positive evidence of one card payment is required, and two separately priced payments are uncertain even when they share a brand.
    const visa = account('Sample Visa', '1111');
    const slip = (date: string, rows: string[]) => {
      const text = ['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n');
      const parsed = parseReceiptText(text);
      return { parsed, id: receipt({ date, total: parsed.total, tender: failClosedTender(parsed.tender, text), cardCharge: parsed.cardCharge, digits: parsed.cardLastFour, brand: parsed.cardBrand, wallet: parsed.wallet }) };
    };
    const noPaymentCharge = charge(visa, '2026-12-10', 90, 'SAMPLE TACOS');
    const noPayment = slip('2026-12-10', ['TACO 90.00 N', 'TOTAL 90.00']);
    const plainCharge = charge(visa, '2026-12-11', 91, 'SAMPLE TACOS');
    const plain = slip('2026-12-11', ['TACO 91.00 N', 'TOTAL 91.00', 'VISA ****1111 91.00']);
    const walletCharge = charge(visa, '2026-12-12', 92, 'AplPay SAMPLE TACOS');
    const wallet = slip('2026-12-12', ['TACO 92.00 N', 'TOTAL 92.00', 'APPLE PAY VISA ****1111 92.00']);
    charge(visa, '2026-12-13', 30, 'SAMPLE TACOS');
    const twoVisa = slip('2026-12-13', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 54.00 VISA 30.00']);
    const repeatCharge = charge(visa, '2026-12-14', 93, 'SAMPLE TACOS');
    const repeated = slip('2026-12-14', ['TACO 93.00 N', 'TOTAL 93.00', 'VISA ****1111 93.00', 'AMOUNT 93.00 VISA ****1111']);
    // Narrower auto (captain's choice): equal amounts are still two payments, digits only the AI model supplied are a hint, and a card item beside one payment is not a second payment.
    charge(visa, '2026-12-15', 42, 'SAMPLE TACOS');
    const equalVisa = slip('2026-12-15', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 42.00 VISA 42.00']);
    charge(visa, '2026-12-16', 94, 'SAMPLE TACOS');
    const aiDigits = receipt({ date: '2026-12-16', total: 94, tender: null, digits: '1111', brand: null });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'ai')").run(aiDigits);
    const greeting = slip('2026-12-17', ['GREETING CARD 4.00 N', 'TACO 80.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
    run();
    const greetingCharge = charge(visa, '2026-12-17', 84, 'SAMPLE TACOS');
    expect(matchOf(greeting.id)).toBeUndefined();
    run();
    expect(matchOf(greeting.id)?.t).toBe(greetingCharge);
    for (const none of [equalVisa.id, aiDigits]) { expect(matchOf(none)).toBeUndefined(); expect(evidenceOf(none)).toBeUndefined(); }
    run();
    for (const none of [noPayment.id, twoVisa.id]) { expect(matchOf(none)).toBeUndefined(); expect(evidenceOf(none)).toBeUndefined(); }
    expect(matchOf(plain.id)?.t).toBe(plainCharge);
    expect(matchOf(wallet.id)?.t).toBe(walletCharge);
    expect(matchOf(repeated.id)?.t).toBe(repeatCharge);
    expect(suggestionsFor(db, noPayment.id)).toMatchObject([{ transactionId: noPaymentCharge }]);
    expect(attachReceipt(db, noPayment.id, noPaymentCharge, { by: 'manual' })).toMatchObject({ ok: true });
    expect(twoVisa.parsed).toMatchObject({ cardCharge: 30, cardLastFour: '1111' });
  });

  it('keeps the card paid on a wrapped cash price, so the exact bank payment links and not the same-store grand total', () => {
    // LEDG-41: the amount the particular card paid; cash priced on its own AMOUNT row is complete, like cash priced on its heading.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 80, 'SAMPLE TACOS');
    const paid = charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'TOTAL 80.00', 'CASH', 'AMOUNT 30.00', 'CARD ****1111', 'AMOUNT 50.00'].join('\n'));
    expect(parsed).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    const r = receipt({ date: '2026-12-19', total: parsed.total ?? undefined, tender: parsed.tender, cardCharge: parsed.cardCharge ?? undefined, digits: parsed.cardLastFour ?? undefined });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(paid);
    expect(evidenceOf(r)).toMatchObject({ a, d: '1111' });
  });

  it('keeps two cards named beside a fee note split, so nothing attaches or is learned', () => {
    // LEDG-41: several card payments, or one that cannot be told apart, are left for a person; the fee note's price must not hide the second card.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    charge(a, '2026-12-19', 30, 'SAMPLE TACOS');
    const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'TOTAL 80.00', 'VISA ****1111 50.00 MASTERCARD ****2222 30.00 SERVICE CHARGE 2.00'].join('\n'));
    expect(parsed).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    const r = receipt({ date: '2026-12-19', total: 80, tender: parsed.tender, cardCharge: parsed.cardCharge ?? undefined, digits: parsed.cardLastFour ?? undefined });
    expect(run().matched).toBe(0);
    expect(matchOf(r)).toBeUndefined();
    expect(evidenceOf(r)).toBeUndefined();
  });

  it('keeps merchandise above an amount-due row out of the payment, so the real unpriced Visa still links', () => {
    // LEDG-41: only the tender after the amount due is the payment; a VISA GIFT CARD product line above it is merchandise.
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 2, 'SAMPLE TACOS');
    const paid = charge(a, '2026-12-19', 52, 'SAMPLE TACOS');
    const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'VISA GIFT CARD 30.00', 'AMOUNT DUE 52.00', 'VISA ****1111'].join('\n'));
    expect(parsed).toMatchObject({ total: 52, tender: 'card', cardCharge: null, cardLastFour: '1111' });
    const r = receipt({ date: '2026-12-19', total: parsed.total ?? undefined, tender: parsed.tender, cardCharge: parsed.cardCharge ?? undefined, digits: parsed.cardLastFour ?? undefined });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(paid);
  });

  it('keeps a parenthesized card number on its payment, so the account that holds it still links', () => {
    // LEDG-49: the actual card number is the clue; LEDG-41: only the fee clause goes, never the payment's own detail.
    account('Sample Checking', '4416');
    const visa = account('Sample Visa', '1111');
    charge(visa, '2026-12-19', 2, 'SAMPLE TACOS');
    const paid = charge(visa, '2026-12-19', 50, 'SAMPLE TACOS');
    const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 50.00 N', 'TOTAL 52.00', 'VISA 50.00 CARD (****1111) SERVICE CHARGE 2.00'].join('\n'));
    expect(parsed).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    const r = receipt({ date: '2026-12-19', total: 52, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(paid);
  });

  it('uses a standalone single-X mask or a comma-separated mask to rule out the wrong account', () => {
    // LEDG-49: a readable number trusted on another account stops the link, so the clue must reach the matcher.
    const a = account('Sample Checking', '4416');
    account('Sample Visa', '1111');
    charge(a, '2026-12-19', 50, 'SAMPLE TACOS');
    for (const tender of [['VISA 50.00 CARD ****1111 INCLUDES SERVICE CHARGE 2.00'], ['VISA 50.00 CARD (****1111) SERVICE CHARGE 2.00'], ['VISA 50.00 CARD (****1111) 2.00 SERVICE CHARGE'], ['VISA 50.00 WITH CARD (****1111) SERVICE CHARGE 2.00'], ['PAID BY CARD', 'AMOUNT 50.00 CARD (****1111) SERVICE CHARGE 2.00'], ['PAID BY CARD 50.00', 'X1111'], ['PAID BY CARD 50.00', 'X 1111'], ['CARD X1111,50.00'], ['VISA X1111,50.00'], ['ENDING: 1111', 'AMOUNT 50.00']]) {
      const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 80.00 N', 'TOTAL 80.00', ...tender].join('\n'));
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
      const r = receipt({ date: '2026-12-19', total: 80, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(0);
      expect(matchOf(r)).toBeUndefined();
    }
    // A three- or four-digit price after the comma is a price, and the mask before it stays readable.
    for (const [line, amount] of [['VISA X1111,250.00', 250], ['CARD X1111,1250.00', 1250]] as [string, number][]) {
      charge(a, '2026-12-19', amount, 'SAMPLE TACOS');
      const parsed = parseReceiptText(['SAMPLE TACOS', '12/19/2026', `TACO ${amount}.00 N`, `TOTAL ${amount}.00`, line].join('\n'));
      expect(parsed).toMatchObject({ tender: 'card', cardCharge: amount, cardLastFour: '1111' });
      const r = receipt({ date: '2026-12-19', total: amount, tender: parsed.tender, cardCharge: parsed.cardCharge, digits: parsed.cardLastFour });
      expect(run().matched).toBe(0);
      expect(matchOf(r)).toBeUndefined();
    }
  });


  it('keeps the whole signed amount after a reference, so a refund never matches a credit of only its last digits', () => {
    const a = account('Sample Checking');
    const truncated = charge(a, '2026-12-19', -250, 'SAMPLE TACOS');
    const slip = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'RETURN RECEIPT', 'TACO 1250.00 N', 'TOTAL 1250.00', 'VISA ****1111 AUTH 123456 -1,250.00'].join('\n'));
    const r = receipt({ refund: true, date: '2026-12-19', total: slip.total as number, tender: slip.tender, cardCharge: slip.cardCharge, digits: slip.cardLastFour });
    expect(run().matched).toBe(0);
    expect(matchOf(r)).toBeUndefined();
    const whole = charge(a, '2026-12-19', -1250, 'SAMPLE TACOS');
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(whole);
    expect(whole).not.toBe(truncated);
  });

  it('keeps the minus of a spaced signed amount, so a refund with no return marker takes the credit and never an equal debit', () => {
    const a = account('Sample Checking');
    const debit = charge(a, '2026-12-19', 1250, 'SAMPLE TACOS');
    const slip = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'TACO 1250.00 N', 'TOTAL 1250.00', 'VISA ****1111 AUTH - 1250.00'].join('\n'));
    expect(slip).toMatchObject({ cardCharge: -1250, isRefund: false });
    const r = receipt({ refund: slip.isRefund, date: '2026-12-19', total: slip.total as number, tender: slip.tender, cardCharge: slip.cardCharge, digits: slip.cardLastFour });
    expect(run().matched).toBe(0);
    expect(matchOf(r)).toBeUndefined();
    const credit = charge(a, '2026-12-19', -1250, 'SAMPLE TACOS');
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(credit);
    expect(credit).not.toBe(debit);
    expect((db.prepare('SELECT last_four FROM receipt_card_evidence WHERE receipt_id = ?').all(r) as { last_four: string }[]).map((e) => e.last_four)).toEqual(['1111']);
  });

  it('stops looking 60 days after the purchase and leaves the receipt in Needs you after 14', () => {
    const a = account('Sample Checking');
    charge(a, '2026-10-05', 25.7, 'SAMPLE TACOS');
    const old = receipt({ date: '2026-10-01' }); // 80 days before TODAY
    expect(run().matched).toBe(0);
    expect(matchOf(old)).toBeUndefined();

    const fresh = receipt({ date: '2026-12-10' });
    expect(stageOf(db, fresh, { today: '2026-12-20' })).toEqual({ stage: 'waiting', reason: 'waiting_for_bank' });
    expect(stageOf(db, fresh, { today: '2026-12-24' })).toEqual({ stage: 'needs', reason: 'no_charge_yet' });
  });

  it('does not run on a receipt that is unread, set aside or paid in cash', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    receipt({ readStatus: 'queued' });
    receipt({ state: 'aside' });
    receipt({ state: 'cash' });
    expect(run().matched).toBe(0);
  });

  it('does nothing automatic through the app path, even with an old stored switch on', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-18', 25.7, 'SAMPLE TACOS');
    const r = receipt();
    setConfig(db, MATCH_AUTO_KEY, '1');
    expect(runReceiptMatching(db, { today: TODAY })).toEqual({ matched: 0, checked: 0 });
    expect(matchOf(r)).toBeUndefined();
    expect(evidenceOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r)).toHaveLength(1);
  });
});

describe('confirmation for every receipt', () => {
  // Captain's direction (LEDG-69): nothing attaches or teaches a card number by itself; a person's pick does, and Undo still works.
  it('leaves a perfect wallet receipt for a pick, keeps AI-only digits out of what a pick teaches, and undoes a pick', () => {
    const visa = account('Sample Visa', '1111');
    const t = charge(visa, '2026-12-19', 25.7, 'AplPay TST* SAMPLE TACOS');
    const r = receipt({ digits: '6650', wallet: 'APPLE PAY' });
    const guess = receipt({ date: '2026-12-18', total: 31.4, digits: '2222', tender: null });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'ai')").run(guess);
    const guessCharge = charge(visa, '2026-12-18', 31.4, 'SAMPLE TACOS');
    expect(runReceiptMatching(db, { today: TODAY })).toMatchObject({ matched: 0 }); // the old switch row is still '1'
    expect(matchOf(r)).toBeUndefined();
    expect(evidenceOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r)).toMatchObject([{ transactionId: t }]);
    expect(stageOf(db, r, { today: TODAY })).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(attachReceipt(db, guess, guessCharge, { by: 'manual' })).toMatchObject({ ok: true });
    expect(evidenceOf(guess)).toBeUndefined();
    expect(attachReceipt(db, r, t, { by: 'manual' })).toMatchObject({ ok: true });
    expect(evidenceOf(r)).toMatchObject({ a: visa, d: '6650', how: 'picked' });
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(matchOf(r)).toBeUndefined();
    expect(evidenceOf(r)).toBeUndefined();
  });

  const aiDigits = (id: number) => db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'ai')").run(id);
  const readSlip = (date: string, rows: string[], extra: { store?: string; typedDigits?: boolean } = {}) => {
    const text = ['SAMPLE TACOS', `${date.slice(5, 7)}/${date.slice(8)}/2026`, ...rows].join('\n');
    const parsed = parseReceiptText(text);
    return receipt({ store: extra.store, date, total: parsed.total, tender: failClosedTender(parsed.tender, text), cardCharge: parsed.cardCharge, digits: parsed.cardLastFour, brand: parsed.cardBrand, wallet: parsed.wallet, typedDigits: extra.typedDigits });
  };

  it('treats Looks right and Not this card the same as a pick: AI-only digits are never saved, typed digits are', () => {
    const visa = account('Sample Visa', '1111');
    const guessCharge = charge(visa, '2026-12-18', 31.4, 'POS 1');
    const guess = receipt({ date: '2026-12-18', total: 31.4, digits: '2222', tender: null });
    aiDigits(guess);
    attachReceipt(db, guess, guessCharge, { by: 'manual' });
    expect(confirmReceiptMatch(db, guess, 1)).toBe(true);
    expect(evidenceOf(guess)).toBeUndefined();
    expect(rejectCardLink(db, guess, { accountId: null })).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 0 });

    const typedCharge = charge(visa, '2026-12-17', 12, 'POS 2');
    const typed = receipt({ date: '2026-12-17', total: 12, digits: '1111', typedDigits: true });
    attachReceipt(db, typed, typedCharge, { by: 'manual' });
    confirmReceiptMatch(db, typed, 1);
    expect(evidenceOf(typed)).toMatchObject({ a: visa, d: '1111', how: 'confirmed' });
    expect(rejectCardLink(db, typed, { accountId: null })).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 1 });
  });

  it('never lets a reread or an account move teach digits nobody picked, confirmed or typed', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650' });
    attachReceipt(db, r, t, { by: 'manual' });
    db.prepare("UPDATE receipts SET card_last_four = '7777' WHERE id = ?").run(r);
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
    db.prepare('UPDATE transactions SET account_id = ? WHERE id = ?').run(jane, t);
    chargeAccountChanged(db, t);
    expect(evidenceOf(r)).toBeUndefined();
    expect(clue('7777', jane)).toBe('new');
  });

  it('suggests the true charge, with no conflict and no hidden charge, when AI-only digits name the wrong card', () => {
    const real = account('Sample Visa', '1111');
    const other = account('Other Visa', '2222');
    const right = charge(real, '2026-12-19', 84, 'SAMPLE TACOS');
    const wrong = charge(other, '2026-12-19', 84, 'POS 77');
    const r = receipt({ date: '2026-12-19', total: 84, digits: '2222', brand: 'VISA' });
    aiDigits(r);
    expect(runReceiptMatching(db, { today: TODAY })).toMatchObject({ matched: 0 });
    const found = suggestionsFor(db, r, { today: TODAY });
    expect(found.map((c) => c.transactionId).sort()).toEqual([right, wrong].sort());
    expect(found.every((c) => c.card === 'unknown')).toBe(true);
    expect(stageOf(db, r, { today: TODAY })).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(attachReceipt(db, r, right, { by: 'manual' })).toMatchObject({ ok: true });
    expect(evidenceOf(r)).toBeUndefined();
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(matchOf(r)).toBeUndefined();
  });

  it('links and learns nothing for a slip with one priced card payment and a second payment, beside an unrelated charge, yet the right charge can be picked and undone', () => {
    const visa = account('Sample Visa', '1111');
    const unrelated = charge(visa, '2026-12-19', 30, 'OTHER PLACE');
    const paid = charge(visa, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 54.00', 'VISA 30.00']);
    expect(runReceiptMatching(db, { today: TODAY })).toMatchObject({ matched: 0 });
    expect(runAutomaticAttach(db, { today: TODAY })).toMatchObject({ matched: 0 });
    expect(matchOf(r)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM transaction_reviews').get()).toEqual({ n: 0 });
    expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toContain(paid);
    expect(unrelated).toBeGreaterThan(0);
    db.prepare('UPDATE transactions SET category_id = 1, note = ? WHERE id = ?').run('by hand', paid);
    expect(attachReceipt(db, r, paid, { by: 'manual' })).toMatchObject({ ok: true });
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(db.prepare('SELECT category_id AS c, note FROM transactions WHERE id = ?').get(paid)).toEqual({ c: 1, note: 'by hand' });
  });

  it('keeps a normal single-payment receipt waiting for a pick too', () => {
    const visa = account('Sample Visa', '1111');
    const t = charge(visa, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
    expect(runReceiptMatching(db, { today: TODAY })).toMatchObject({ matched: 0 });
    expect(matchOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r, { today: TODAY })).toMatchObject([{ transactionId: t, card: 'match', store: true }]);
    expect(stageOf(db, r, { today: TODAY })).toMatchObject({ stage: 'needs', reason: 'pick' });
  });

  it('suggests charges only from one day before to five days after the receipt, and nothing once the receipt is older than the look-back', () => {
    const a = account('Sample Checking');
    const early = charge(a, '2026-12-16', 25.7, 'SAMPLE TACOS');
    const dayBefore = charge(a, '2026-12-17', 25.7, 'SAMPLE TACOS');
    const lateEdge = charge(a, '2026-12-23', 25.7, 'SAMPLE TACOS');
    const tooLate = charge(a, '2026-12-24', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null });
    const found = suggestionsFor(db, r, { today: '2026-12-24' }).map((c) => c.transactionId).sort();
    expect(found).toEqual([dayBefore, lateEdge].sort());
    expect(found).not.toContain(early);
    expect(found).not.toContain(tooLate);

    const oldCharge = charge(a, '2026-09-01', 40, 'SAMPLE TACOS');
    const old = receipt({ date: '2026-09-01', total: 40, digits: null });
    expect(suggestionsFor(db, old, { today: '2026-10-31' }).map((c) => c.transactionId)).toEqual([oldCharge]);
    expect(suggestionsFor(db, old, { today: '2026-11-01' })).toEqual([]);
    expect(attachReceipt(db, old, oldCharge, { by: 'manual' })).toMatchObject({ ok: true });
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

describe('what the review of the first version found', () => {
  const openReview = (txn: number) => db.prepare("SELECT status, note FROM transaction_reviews WHERE transaction_id = ?").get(txn) as { status: string; note: string | null } | undefined;
  const categorize = (txn: number) => db.prepare('UPDATE transactions SET category_id = 1 WHERE id = ?').run(txn);

  it('keeps an Undo final: a later run does not link the same charge again, and a person still can', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null });
    expect(run().matched).toBe(1);
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(run().matched).toBe(0);
    expect(suggestionsFor(db, r).map((c) => c.transactionId)).toEqual([t]);
    expect(attachReceipt(db, r, t, { by: 'manual' })).toMatchObject({ ok: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_match_rejections').get()).toEqual({ n: 0 });
  });

  it('matches a charge that already has someone else\'s open Review item, leaves that item alone, and still offers Undo', () => {
    const a = account('Sample Checking', null);
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note) VALUES (?, 'open', 'manual', 'Check this one')").run(t);
    const r = receipt({ digits: '6650' });
    expect(run().matched).toBe(1);
    expect(db.prepare('SELECT matched_by AS by, review_opened AS opened FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ by: 'auto', opened: 0 });
    expect(pendingLooks(db)).toMatchObject([{ receiptId: r, noted: { lastFour: '6650', accountName: 'Sample Checking' } }]);
    expect(openReview(t)).toEqual({ status: 'open', note: 'Check this one' });
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(openReview(t)).toEqual({ status: 'open', note: 'Check this one' });
    expect(evidenceOf(r)).toBeUndefined();
  });

  it('closes the Review item its own match opened, but not one a person has since reopened, reassigned or re-worded', () => {
    const a = account('Sample Checking');
    db.prepare("INSERT INTO users (id, username, role) VALUES (2, 'sample-member', 'member')").run();
    const mine = (amount: number): { t: number; r: number } => {
      const t = charge(a, '2026-12-19', amount, 'SAMPLE TACOS');
      categorize(t);
      const r = receipt({ digits: null, date: '2026-12-19', total: amount });
      run();
      expect(db.prepare('SELECT review_opened AS opened FROM receipt_matches WHERE receipt_id = ?').get(r)).toEqual({ opened: 1 });
      return { t, r };
    };
    const untouched = mine(25.7);
    unmatchReceipt(db, untouched.r);
    expect(openReview(untouched.t)?.status).toBe('resolved');

    // A person resolving then reopening the item through Review (reason and flagger unchanged, even the note and assignee as they were) takes it over.
    const reopened = mine(31.4);
    db.prepare("UPDATE transaction_reviews SET status = 'resolved' WHERE transaction_id = ?").run(reopened.t);
    reviewTakenOver(db, reopened.t);
    db.prepare("UPDATE transaction_reviews SET status = 'open' WHERE transaction_id = ?").run(reopened.t);
    unmatchReceipt(db, reopened.r);
    expect(openReview(reopened.t)?.status).toBe('open');
  });

  it('shows what Undo will forget from the evidence that stands, never from the stored Review note', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    const r = receipt({ digits: '6650', date: '2026-12-19' });
    run();
    const note = openReview(t)?.note;
    expect(note).not.toContain('Noted');
    expect(pendingLooks(db)[0].noted).toEqual({ lastFour: '6650', accountName: 'Sample Checking' });
    db.prepare("UPDATE accounts SET name = 'Renamed Checking' WHERE id = ?").run(a);
    expect(pendingLooks(db)[0].noted).toEqual({ lastFour: '6650', accountName: 'Renamed Checking' });
    // A second receipt with the same number confirmed makes it trusted, so the first no longer teaches anything.
    const t2 = charge(a, '2026-12-10', 8, 'POS 1');
    const second = receipt({ digits: '6650', date: '2026-12-10', total: 8 });
    attachReceipt(db, second, t2, { by: 'manual' });
    expect(pendingLooks(db)[0].noted).toBeNull();
    rejectCardLink(db, r, { accountId: null });
    expect(openReview(t)?.note).toBe(note);
    unmatchReceipt(db, r);
    expect(openReview(t)?.status).toBe('resolved');
  });

  it('leaves a resolved household Review row alone when a charge is matched automatically, and still offers Undo', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note, flagged_by) VALUES (?, 'resolved', 'manual', 'Checked with the bank', 1)").run(t);
    const r = receipt({ digits: null, date: '2026-12-19' });
    expect(run().matched).toBe(1);
    expect(openReview(t)).toEqual({ status: 'resolved', note: 'Checked with the bank' });
    expect(pendingLooks(db)).toMatchObject([{ receiptId: r, reviewOpened: false }]);
  });

  it('records typing only for the event of typing digits, so a move to another account neither promotes nor clears a refusal', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650', typedDigits: true });
    attachReceipt(db, r, t, { by: 'manual' });
    expect(evidenceOf(r)?.how).toBe('typed');
    db.prepare("INSERT INTO receipt_card_refusals (account_id, last_four) VALUES (?, '6650')").run(jane);
    db.prepare('UPDATE transactions SET account_id = ? WHERE id = ?').run(jane, t);
    chargeAccountChanged(db, t);
    expect(evidenceOf(r)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals WHERE account_id = ?').get(jane)).toEqual({ n: 1 });
    refreshEvidence(db, r, { typedEdit: true }); // typing the digits again is a person's word
    expect(evidenceOf(r)).toEqual({ a: jane, d: '6650', how: 'typed' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals WHERE account_id = ?').get(jane)).toEqual({ n: 0 });
  });

  it('upgrades an automatic observation when a person types the same digits', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650', date: '2026-12-19' });
    run();
    expect(evidenceOf(r)?.how).toBe('auto');
    refreshEvidence(db, r, { typedEdit: true });
    expect(evidenceOf(r)).toEqual({ a: john, d: '6650', how: 'typed' });
    expect(matchOf(r)?.t).toBe(t);
  });

  it('suggests the charges the tip rule names and nothing else, even when the tender equals the total', () => {
    const a = account('Sample Checking');
    const r = receipt({ store: 'Sample Grill', total: 100, cardCharge: 100, tip: 0, digits: null, date: '2026-12-19' });
    const rows = [[99.99, false], [100, true], [130, true], [130.01, false]] as const;
    const ids = rows.map(([amount]) => charge(a, '2026-12-19', amount, 'SAMPLE GRILL'));
    const found = suggestionsFor(db, r);
    expect(found.filter((c) => c.tipSuggestion).map((c) => c.transactionId).sort()).toEqual([ids[1], ids[2]].sort());
    expect(found.map((c) => c.transactionId).sort()).toEqual([ids[1], ids[2]].sort());
    expect(found.every((c) => !c.eligible)).toBe(true);

    const apart = receipt({ store: 'Sample Grill', total: 100, cardCharge: 80, tip: 0, digits: null, date: '2026-12-19' });
    const eighty = charge(a, '2026-12-19', 80, 'SAMPLE GRILL');
    const eightyFive = charge(a, '2026-12-19', 85, 'SAMPLE GRILL');
    const ours = suggestionsFor(db, apart);
    expect(ours.find((c) => c.transactionId === eighty)).toBeUndefined(); // the printed card amount is not in the tip range
    expect(ours.find((c) => c.transactionId === eightyFive)).toBeUndefined();
    const hundred = charge(a, '2026-12-19', 100, 'SAMPLE GRILL');
    expect(suggestionsFor(db, apart).map((c) => c.transactionId).sort()).toEqual([ids[1], ids[2], hundred].sort());
  });

  it('keeps a person\'s card correction through later saves and rereads, and shows the corrected account', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const t = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    run();
    rejectCardLink(db, r, { accountId: jane });
    refreshEvidence(db, r); // what any PATCH or reread ends in
    expect(evidenceOf(r)).toEqual({ a: jane, d: '6650', how: 'picked' });
    expect(linkedCardClue(db, r)).toMatchObject({ accountId: jane, accountName: "Jane's Visa" });
    expect(db.prepare('SELECT account_id AS a FROM receipt_card_refusals').all()).toEqual([{ a: john }]);
    expect(t).toBeGreaterThan(0);

    // Refusing without naming another account is kept too: the refused number is not relearned.
    const other = receipt({ digits: '7777' });
    const t2 = charge(john, '2026-12-19', 9.0, 'SAMPLE TACOS');
    db.prepare('UPDATE receipts SET total = 9.0 WHERE id = ?').run(other);
    run();
    rejectCardLink(db, other, { accountId: null });
    refreshEvidence(db, other);
    expect(evidenceOf(other)).toBeUndefined();
    expect(t2).toBeGreaterThan(0);
  });

  it('withdraws what a match learned from digits a reread discards, and keeps digits a person typed', () => {
    const john = account("John's Visa", '4416');
    charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const read = receipt({ digits: '6650' });
    run();
    expect(evidenceOf(read)?.d).toBe('6650');
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(read);
    resetReading(db, read);
    expect(evidenceOf(read)).toBeUndefined();
    expect(clue('6650', john)).toBe('new');

    const typed = receipt({ digits: '6651', typedDigits: true, date: '2026-12-10', total: 8.0 });
    const t = charge(john, '2026-12-10', 8.0, 'POS 1');
    attachReceipt(db, typed, t, { by: 'manual' });
    resetReading(db, typed);
    expect(evidenceOf(typed)).toMatchObject({ d: '6651', how: 'typed' });
  });

  it('moves what a charge taught to the new account when the charge is moved, leaving a person\'s correction alone', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const t = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    run();
    expect(evidenceOf(r)?.a).toBe(john);
    db.prepare('UPDATE transactions SET account_id = ? WHERE id = ?').run(jane, t);
    chargeAccountChanged(db, t);
    expect(evidenceOf(r)).toBeUndefined(); // nobody decided these digits for the new account
    expect(clue('6650', john)).toBe('new');

    rejectCardLink(db, r, { accountId: john });
    db.prepare('UPDATE transactions SET account_id = ? WHERE id = ?').run(john, t);
    chargeAccountChanged(db, t);
    expect(evidenceOf(r)).toEqual({ a: john, d: '6650', how: 'picked' });
  });

  it('closes the Review item and forgets the number when a matched receipt is deleted', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    const r = receipt({ digits: '6650' });
    run();
    releaseReceiptLink(db, r, 1);
    db.prepare('DELETE FROM receipts WHERE id = ?').run(r);
    expect(openReview(t)?.status).toBe('resolved');
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
  });

  it('never attaches a receipt paid in cash by itself, and puts it in Needs you', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null, tender: 'cash' });
    expect(run().matched).toBe(0);
    expect(stageOf(db, r, { today: TODAY })).toEqual({ stage: 'needs', reason: 'paid_cash' });
  });

  it('matches a refund printed with a negative total to money coming in', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const r = receipt({ total: -25.7, digits: null });
    expect(run().matched).toBe(1);
    expect(matchOf(r)?.t).toBe(back);
  });

  it('suggests a plausible adjusted amount or a tip, never attaches it, and lists the receipt in Needs you', () => {
    const a = account('Sample Checking');
    const held = charge(a, '2026-12-19', 90.0, 'SAMPLE HOTEL');
    const hotel = receipt({ store: 'Sample Hotel', total: 100.0, digits: null });
    expect(run().matched).toBe(0);
    expect(suggestionsFor(db, hotel)).toMatchObject([{ transactionId: held, adjusted: true, tipSuggestion: false, eligible: false }]);
    expect(stageOf(db, hotel, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });

    const dinner = receipt({ store: 'Sample Grill', total: 40.0, tip: 0, digits: null, date: '2026-12-10' });
    const posted = charge(a, '2026-12-11', 48.0, 'SAMPLE GRILL');
    expect(suggestionsFor(db, dinner)).toMatchObject([{ transactionId: posted, tipSuggestion: true }]);
    expect(stageOf(db, dinner, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });

    const far = charge(a, '2026-12-19', 140.0, 'SAMPLE HOTEL');
    expect(suggestionsFor(db, hotel).map((c) => c.transactionId)).not.toContain(far);
  });

  it('never attaches by itself while the receipt has a tip line, however it is filled in, and suggests the charge from the total up', () => {
    const a = account('Sample Checking');
    const exact = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const tipped = charge(a, '2026-12-19', 31.0, 'SAMPLE TACOS');
    for (const fields of [{ tip: 0 }, { tip: 0, cardCharge: 25.7 }, { tip: 4 }]) {
      const r = receipt({ digits: null, ...fields });
      expect(run().matched, JSON.stringify(fields)).toBe(0);
      expect(suggestionsFor(db, r).map((c) => c.transactionId)).toEqual([exact, tipped]);
      expect(stageOf(db, r, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });
      db.prepare('DELETE FROM receipts WHERE id = ?').run(r);
    }
  });

  it('shows an adjusted amount only when the store or the card also fits', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 90.0, 'UNRELATED MERCHANT');
    const hotel = receipt({ store: 'Sample Hotel', total: 100.0, digits: null });
    expect(suggestionsFor(db, hotel)).toEqual([]);
    expect(stageOf(db, hotel, { today: TODAY })).toEqual({ stage: 'waiting', reason: 'waiting_for_bank' });
  });

  it('leaves a receipt paid by several cards, or by gift card only, for a person', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const split = receipt({ digits: null, tender: 'split' });
    const gift = receipt({ digits: null, tender: 'other', date: '2026-12-18', store: 'Sample Tacos' });
    expect(run().matched).toBe(0);
    expect(stageOf(db, split, { today: TODAY })).toEqual({ stage: 'needs', reason: 'split_tender' });
    expect(stageOf(db, gift, { today: TODAY })).toEqual({ stage: 'needs', reason: 'not_card' });
  });

  it('flags a second photo of an already matched purchase instead of linking it to a lookalike charge', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const first = receipt({ digits: null });
    run();
    expect(matchOf(first)).toBeDefined();
    const second = receipt({ digits: null, store: 'SAMPLE TACOS' });
    charge(a, '2026-12-20', 25.7, 'SAMPLE TACOS');
    expect(run().matched).toBe(0);
    expect(stageOf(db, second, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });

    const different = receipt({ digits: null, store: 'Sample Hardware', total: 12.0 });
    charge(a, '2026-12-19', 12.0, 'SAMPLE HARDWARE');
    expect(run().matched).toBe(1);
    expect(matchOf(different)).toBeDefined();
  });

  it('does not let a receipt past the 60-day look-back rival a fresh one for the same charge', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-10-21', 25.7, 'SAMPLE TACOS');
    receipt({ date: '2026-10-20', digits: null }); // 61 days before TODAY: no longer looked for
    const fresh = receipt({ date: '2026-10-21', digits: null }); // 60 days: still looked for
    expect(run().matched).toBe(1);
    expect(matchOf(fresh)?.t).toBe(t);
  });

  it('flags two photos of one purchase before any charge posts, and once one charge arrives, but not two different cards', () => {
    const a = account('Sample Checking');
    const first = receipt({ digits: null });
    const second = receipt({ digits: null, store: 'SAMPLE TACOS' });
    expect(stageOf(db, first, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    expect(run().matched).toBe(0); // the tie rule holds both back
    expect(stageOf(db, second, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });

    // The same store, day and amount on a clearly different card is a different purchase.
    db.prepare('DELETE FROM receipts').run();
    const mine = receipt({ digits: '1111' });
    const yours = receipt({ digits: '2222' });
    expect(stageOf(db, mine, { today: TODAY }).reason).not.toBe('possible_duplicate');
    expect(stageOf(db, yours, { today: TODAY }).reason).not.toBe('possible_duplicate');
  });

  it('lets a different card\'s receipt attach even though a lookalike one already took a charge', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const mine = receipt({ digits: '1111' });
    run();
    expect(matchOf(mine)).toBeDefined();
    const yours = receipt({ digits: '2222' });
    const t2 = charge(a, '2026-12-20', 25.7, 'SAMPLE TACOS');
    expect(run().matched).toBe(1);
    expect(matchOf(yours)?.t).toBe(t2);
  });

  it('does not let a same-store receipt from outside the date window rival a charge', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    receipt({ date: '2026-11-25', digits: null }); // still inside the 60-day look-back, 24 days before the charge
    const mine = receipt({ date: '2026-12-18', digits: null });
    expect(run().matched).toBe(1);
    expect(matchOf(mine)?.t).toBe(t);
    const inWindow = charge(a, '2026-12-22', 8.0, 'SAMPLE TACOS');
    const near = receipt({ date: '2026-12-21', total: 8.0, digits: null });
    const rival = receipt({ date: '2026-12-20', total: 8.0, digits: null });
    expect(run().matched).toBe(0); // both are in the window of that charge: a tie
    expect([matchOf(near), matchOf(rival)]).toEqual([undefined, undefined]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_matches WHERE transaction_id = ?').get(inWindow)).toEqual({ n: 0 });
  });

  it('keeps "a card not in Ledger" through Looks right and rereads, and teaches no account', () => {
    const john = account("John's Visa", '4416');
    charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    run();
    rejectCardLink(db, r, { accountId: null });
    expect(linkedCardClue(db, r)).toEqual({ clue: 'new', accountId: null, accountName: null, how: null });
    expect(confirmReceiptMatch(db, r, 1)).toBe(true);
    expect(evidenceOf(r)).toBeUndefined();
    db.prepare("UPDATE receipts SET card_last_four = '7777' WHERE id = ?").run(r);
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
    expect(db.prepare('SELECT account_id AS a FROM receipt_card_refusals').all()).toEqual([{ a: john }]);
  });

  it('restores a pick or confirmation when a reread reads the same digits, and a hint-free typed brand after a reread', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650', brand: 'VISA' });
    attachReceipt(db, r, t, { by: 'manual' });
    expect(clue('6650', john)).toBe('match');
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(r);
    resetReading(db, r);
    expect(clue('6650', john)).toBe('new');
    db.prepare("UPDATE receipts SET card_last_four = '6650' WHERE id = ?").run(r); // the reread read the same digits
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toEqual({ a: john, d: '6650', how: 'picked' });
    db.prepare("INSERT OR IGNORE INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(r);
    resetReading(db, r); // discarded again, then read differently
    db.prepare("UPDATE receipts SET card_last_four = '9999' WHERE id = ?").run(r); // different digits do not inherit the pick
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();

    const typed = receipt({ digits: '4416', typedDigits: true, brand: 'VISA', date: '2026-12-10', total: 8.0 });
    const t2 = charge(john, '2026-12-10', 8.0, 'POS 1');
    attachReceipt(db, typed, t2, { by: 'manual' });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardBrand', 'builtin')").run(typed);
    db.prepare("UPDATE receipts SET card_brand = NULL WHERE id = ?").run(typed);
    resetReading(db, typed);
    expect((db.prepare('SELECT brand FROM receipt_card_evidence WHERE receipt_id = ?').get(typed) as { brand: string | null }).brand).toBeNull();
  });

  it('does not carry a pick, confirmation or typed trust to digits that were never verified', () => {
    const john = account("John's Visa", '4416');
    const jane = account("Jane's Visa", '5521');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650' });
    attachReceipt(db, r, t, { by: 'manual' });
    confirmReceiptMatch(db, r, 1);
    expect(evidenceOf(r)?.how).toBe('confirmed');
    db.prepare("UPDATE receipts SET card_last_four = '6651' WHERE id = ?").run(r); // an edit that is not a typed field
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();

    // An explicit account stays, the new digits are only learned, and a refusal of them is not lifted.
    rejectCardLink(db, r, { accountId: jane });
    db.prepare("INSERT INTO receipt_card_refusals (account_id, last_four) VALUES (?, '7777')").run(jane);
    db.prepare("UPDATE receipts SET card_last_four = '7777' WHERE id = ?").run(r);
    resetReading(db, r);
    db.prepare("UPDATE receipts SET card_last_four = '7777' WHERE id = ?").run(r); // the reread read different digits
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
    expect(db.prepare('SELECT account_id AS a, last_four AS d FROM receipt_card_refusals WHERE last_four = ?').get('7777')).toEqual({ a: jane, d: '7777' });
  });

  it('restores a confirmation after a real reset when the reread reads the same digits', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650' });
    attachReceipt(db, r, t, { by: 'manual' });
    confirmReceiptMatch(db, r, 1);
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(r);
    resetReading(db, r);
    db.prepare("UPDATE receipts SET card_last_four = '6650' WHERE id = ?").run(r);
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toEqual({ a: john, d: '6650', how: 'confirmed' });
  });

  it('suggests charges from the receipt total through 30% above it, not from the tender amount, and never a lower one', () => {
    const a = account('Sample Checking');
    const r = receipt({ store: 'Sample Grill', total: 100, cardCharge: 80, tip: 0, digits: null, date: '2026-12-19' });
    const low = charge(a, '2026-12-19', 85, 'SAMPLE GRILL');
    const floor = charge(a, '2026-12-19', 100, 'SAMPLE GRILL');
    const top = charge(a, '2026-12-19', 130, 'SAMPLE GRILL');
    charge(a, '2026-12-19', 130.5, 'OTHER PLACE');
    const found = suggestionsFor(db, r);
    expect(found.filter((c) => c.tipSuggestion).map((c) => c.transactionId).sort()).toEqual([floor, top].sort());
    expect(found.find((c) => c.transactionId === low)?.tipSuggestion ?? false).toBe(false);
    expect(run().matched).toBe(0);
  });

  it('lets a sale and a refund of the same amount, store and card each take their own charge', () => {
    const a = account('Sample Checking', '6650');
    const out = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const sale = receipt({ date: '2026-12-19' });
    const refund = receipt({ date: '2026-12-19', refund: true });
    expect(run().matched).toBe(2);
    expect(matchOf(sale)?.t).toBe(out);
    expect(matchOf(refund)?.t).toBe(back);
    expect(stageOf(db, sale, { today: TODAY }).reason).not.toBe('possible_duplicate');
  });

  it('keeps another receipt\'s refusal when an older receipt with stored strength is saved or reread', () => {
    const john = account("John's Visa", '4416');
    const a = receipt({ digits: '6650', date: '2026-12-10', total: 8 });
    const ta = charge(john, '2026-12-10', 8, 'POS 1');
    attachReceipt(db, a, ta, { by: 'manual' });
    confirmReceiptMatch(db, a, 1);
    const b = receipt({ digits: '6650', date: '2026-12-19' });
    const tb = charge(john, '2026-12-19', 25.7, 'POS 2');
    attachReceipt(db, b, tb, { by: 'manual' });
    rejectCardLink(db, b, { accountId: null }); // B's person says 6650 is not John's Visa
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals WHERE account_id = ?').get(john)).toEqual({ n: 1 });
    refreshEvidence(db, a); // a note-only save or a same-digit reread of A
    expect(evidenceOf(a)).toEqual({ a: john, d: '6650', how: 'confirmed' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals WHERE account_id = ?').get(john)).toEqual({ n: 1 });
  });

  it('offers a tip-line receipt only the charges from its total through 30% above, not its smaller printed card amount', () => {
    const a = account('Sample Checking');
    const r = receipt({ store: 'Sample Grill', total: 100, cardCharge: 80, tip: 0, digits: null, date: '2026-12-19' });
    const exactTender = charge(a, '2026-12-19', 80, 'SAMPLE GRILL');
    const inRange = charge(a, '2026-12-19', 112, 'SAMPLE GRILL');
    expect(suggestionsFor(db, r).map((c) => c.transactionId)).toEqual([inRange]);
    expect(stageOf(db, r, { today: TODAY })).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(exactTender).toBeGreaterThan(0);
  });
});

