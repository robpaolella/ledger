import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrateReceipts } from '../src/db/migrate-receipts.js';
import { migrateReceiptMatching } from '../src/db/migrate-receipt-matching.js';
import { migrateReceiptSplits } from '../src/db/migrate-receipt-splits.js';

const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', () => ({ get sqlite() { return handle.current; } }));

import {
  attachReceipt, confirmReceiptMatch, MATCH_AUTO_KEY, rejectCardLink, stageOf, stripWalletPrefix, storesAgree,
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
    CREATE TABLE category_feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, transaction_id INTEGER, kind TEXT NOT NULL DEFAULT 'correction');
    INSERT INTO users (id, username, role) VALUES (1, 'sample-owner', 'owner');
    INSERT INTO categories (id, display_name) VALUES (1, 'Groceries'), (2, 'Personal Supplies');
  `);
  migrateReceipts(d);
  migrateReceiptMatching(d);
  migrateReceiptSplits(d);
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

// A match an earlier version made by itself: the app no longer makes one, but Review, Undo and the evidence it taught still have to work.
const legacy = (receiptId: number, txnId: number): void => { expect(attachReceipt(db, receiptId, txnId, { by: 'auto' })).toMatchObject({ ok: true }); };
const matchOf = (receiptId: number) => db.prepare('SELECT transaction_id AS t, matched_by AS by FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { t: number; by: string } | undefined;
const evidenceOf = (receiptId: number) => db.prepare('SELECT account_id AS a, last_four AS d, how FROM receipt_card_evidence WHERE receipt_id = ?').get(receiptId) as { a: number; d: string; how: string } | undefined;
const clue = (digits: string | null, accountId: number, except: number | null = null) => cardClue(loadCardBook(db, except), digits, accountId);

// The 60-day look-back reads today's date, so the fixed December 2026 dates need a fixed today.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 20, 12));
  db = fixture();
  handle.current = db;
  nextAccount = 1;
  // An older version stored this switch on; it must change nothing.
  setConfig(db, MATCH_AUTO_KEY, '1');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a first wallet receipt', () => {
  it('keeps what an earlier automatic match did: notes the new number, asks a person to look in Review, and does not trust it yet', () => {
    const johnVisa = account("John's Visa", '4416');
    const t = charge(johnVisa, '2026-12-19', 25.7, 'AplPay TST* SAMPLE TACOS');
    const r = receipt({ digits: '6650', wallet: 'APPLE PAY' });

    expect(clue('6650', johnVisa)).toBe('new');
    legacy(r, t);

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

    expect(matchOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r)).toMatchObject([{ transactionId: t, card: 'new', store: false }]);
    expect(stageOf(db, r, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });
  });

  it('offers a charge on amount and date alone only as a suggestion, with the digits unreadable', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-18', 25.7, 'SOMETHING ELSE ENTIRELY');
    const r = receipt({ digits: null });
    expect(matchOf(r)).toBeUndefined();
    expect(suggestionsFor(db, r, { today: TODAY })).toMatchObject([{ transactionId: t, store: false, card: 'unknown' }]);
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

  it('trusts the number after a second receipt was matched to the same account by an earlier version', () => {
    const { johnVisa, t1, t2, r1, r2 } = twoTrusting();
    legacy(r1, t1);
    legacy(r2, t2);
    expect(clue('6650', johnVisa)).toBe('match');

    // With the number trusted, a later earlier-version match on the card alone still teaches the same evidence.
    const t3 = charge(johnVisa, '2026-12-15', 9.99, 'POS 8841 MPLS');
    const r3 = receipt({ date: '2026-12-15', total: 9.99, store: 'Sample Tacos' });
    legacy(r3, t3);
    expect(matchOf(r3)?.t).toBe(t3);
    expect([evidenceOf(r1)?.how, evidenceOf(r2)?.how, evidenceOf(r3)?.how]).toEqual(['auto', 'auto', 'auto']);
  });

  it('forgets the number when one of the two matches is undone, and trusts it again when it is matched anew', () => {
    const { johnVisa, t1, t2, r1, r2 } = twoTrusting();
    legacy(r1, t1);
    legacy(r2, t2);
    expect(clue('6650', johnVisa)).toBe('match');
    expect(unmatchReceipt(db, r1)).toBe(true);
    expect(evidenceOf(r1)).toBeUndefined();
    expect(clue('6650', johnVisa)).toBe('new');
    // A person's own pick of the same charge is still possible, and trusts the number at once.
    expect(attachReceipt(db, r1, t1, { by: 'manual' })).toMatchObject({ ok: true });
    expect(clue('6650', johnVisa)).toBe('match');
  });

  it('forgets what only the match taught when its receipt or its transaction is deleted', () => {
    const { johnVisa, t1, t2, r1, r2 } = twoTrusting();
    legacy(r1, t1);
    legacy(r2, t2);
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
    legacy(auto, t);
    expect(evidenceOf(auto)?.how).toBe('auto');
    expect(clue('3333', johnVisa)).toBe('new');
    expect(confirmReceiptMatch(db, auto, 1)).toBe(true);
    expect(evidenceOf(auto)?.how).toBe('confirmed');
    expect(clue('3333', johnVisa)).toBe('match');
    expect((db.prepare('SELECT status FROM transaction_reviews WHERE transaction_id = ?').get(t) as { status: string }).status).toBe('resolved');
  });

  it('Not this card forgets the number for that account, keeps the link, and an earlier-version match never relearns it', () => {
    const johnVisa = account("John's Visa", '4416');
    const janeVisa = account("Jane's Visa", '5521');
    const t1 = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r1 = receipt({ digits: '6650' });
    legacy(r1, t1);
    expect(matchOf(r1)?.t).toBe(t1);
    db.prepare('UPDATE transactions SET category_id = 1 WHERE id = ?').run(t1);

    expect(rejectCardLink(db, r1, { accountId: null })).toBe(true);
    expect(matchOf(r1)?.t).toBe(t1);
    expect(evidenceOf(r1)).toBeUndefined();
    expect(db.prepare('SELECT account_id AS a, last_four AS d FROM receipt_card_refusals').all()).toEqual([{ a: johnVisa, d: '6650' }]);
    expect((db.prepare('SELECT category_id FROM transactions WHERE id = ?').get(t1) as { category_id: number }).category_id).toBe(1);

    const t2 = charge(johnVisa, '2026-12-19', 8.0, 'SAMPLE TACOS');
    const r2 = receipt({ digits: '6650', total: 8.0 });
    legacy(r2, t2);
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
    const t = charge(johnVisa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    legacy(r, t);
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

  it('learns a replacement plastic number on its first receipt and leaves a one-off online number neutral', () => {
    const john = account("John's Visa", '4416');
    const t0 = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const replacement = receipt({ digits: '7788' });
    legacy(replacement, t0);
    expect(evidenceOf(replacement)).toEqual({ a: john, d: '7788', how: 'auto' });

    // A virtual number used once: matched on the store, learned as a single note, and never trusted or blocking.
    const t1 = charge(john, '2026-12-20', 14.0, 'SAMPLE TACOS');
    const oneOff = receipt({ digits: '0042', total: 14.0, date: '2026-12-20' });
    legacy(oneOff, t1);
    expect(matchOf(oneOff)).toBeDefined();
    expect(clue('0042', john)).toBe('new');
  });
});

describe('what has to agree', () => {
  it('suggests only inside the window: one day before to five days after the receipt', () => {
    const a = account('Sample Checking');
    const edge = [['2026-12-17', true], ['2026-12-23', true], ['2026-12-16', false], ['2026-12-24', false]] as const;
    for (const [date, inside] of edge) {
      db.exec('DELETE FROM receipt_matches; DELETE FROM receipts; DELETE FROM transactions;');
      charge(a, date, 25.7, 'SAMPLE TACOS');
      const r = receipt({ date: '2026-12-18' });
      expect(suggestionsFor(db, r, { today: TODAY }).length, date).toBe(inside ? 1 : 0);
    }
  });

  it('suggests a charge above a tip-line receipt total, within 30%', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 29.5, 'SAMPLE TACOS');
    const r = receipt({ total: 25.0, tip: 0 });
    expect(suggestionsFor(db, r)).toMatchObject([{ transactionId: t, tipSuggestion: true }]);
    charge(a, '2026-12-19', 40.0, 'SAMPLE TACOS'); // more than 30% above
    expect(suggestionsFor(db, r)).toHaveLength(1);
  });

  it('suggests a refund receipt only money coming in at its store', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS'); // money out
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const r = receipt({ refund: true });
    expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toEqual([back]);
  });

  it('keeps an unrelated credit on the same card out of a refund\'s suggestions, while a credit at the store is offered', () => {
    const a = account('Sample Checking', '6650');
    const unrelated = charge(a, '2026-12-19', -25.7, 'PAYROLL ADJUSTMENT');
    const r = receipt({ refund: true });
    expect(unrelated).toBeGreaterThan(0);
    expect(suggestionsFor(db, r, { today: TODAY })).toEqual([]); // a refund is offered only a credit at its store
    const genuine = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toEqual([genuine]);
  });

  for (const [date, small, big, card] of [['2026-12-12', 6, 51, 'CARD ****1111 51.00'], ['2026-12-14', 7, 52, 'VISA ****1111 52.00']] as const) {
    it(`suggests the exact charge for a purchased gift card holder before an opening due (${card})`, () => {
      // LEDG-41: items are purchases and the actual card's amount links one clear charge, branded or not.
      const a = account('Sample Checking');
      charge(a, date, small, 'SAMPLE TACOS');
      const exact = charge(a, date, big, 'SAMPLE TACOS');
      const held = parseReceiptText(['SAMPLE TACOS', `12/${date.slice(8)}/2026`, 'BREAD 45.00 N', `GIFT CARD HOLDER ${small}.00`, `AMOUNT DUE ${big}.00`, card].join('\n'));
      // No total is stored, so only the card's own amount can tell the exact charge from the holder's price.
      const r = receipt({ date, total: null, tender: held.tender, cardCharge: held.cardCharge, digits: held.cardLastFour });
      expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toEqual([exact]);
      expect(held).toMatchObject({ tender: 'card', cardCharge: big, cardLastFour: '1111' });
    });
    it(`stores both purchases for a gift card holder before an opening due (${card})`, () => {
      const held = parseReceiptText(['SAMPLE TACOS', `12/${date.slice(8)}/2026`, 'BREAD 45.00 N', `GIFT CARD HOLDER ${small}.00`, `AMOUNT DUE ${big}.00`, card].join('\n'));
      expect(held.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    });
  }

  it('stops looking 60 days after the purchase and leaves the receipt in Needs you after 14', () => {
    const a = account('Sample Checking');
    charge(a, '2026-10-05', 25.7, 'SAMPLE TACOS');
    const old = receipt({ date: '2026-10-01' }); // 80 days before TODAY
    expect(suggestionsFor(db, old, { today: TODAY })).toEqual([]);

    const fresh = receipt({ date: '2026-12-10' });
    expect(stageOf(db, fresh, { today: '2026-12-20' })).toEqual({ stage: 'waiting', reason: 'waiting_for_bank' });
    expect(stageOf(db, fresh, { today: '2026-12-24' })).toEqual({ stage: 'needs', reason: 'no_charge_yet' });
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

  const savedItems = (id: number) => db.prepare('SELECT description, amount, category_id AS c FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(id);
  const addItems = (id: number) => db.prepare("INSERT INTO receipt_items (receipt_id, position, description, amount, category_id) VALUES (?, 0, 'TACO', 84, 1)").run(id);

  it('reads a $54 and $30 Visa-1111 slip beside a same-store $30 rival: no link, no learning, and the $84 charge can be picked and undone with saved items intact', () => {
    const visa = account('Sample Visa', '1111');
    const rival = charge(visa, '2026-12-19', 30, 'SAMPLE TACOS');
    const paid = charge(visa, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 54.00', 'VISA ****1111 30.00']);
    addItems(r);
    expect(db.prepare('SELECT tender FROM receipts WHERE id = ?').get(r)).not.toEqual({ tender: 'card' }); // two priced payments are not read as one card payment
    expect(matchOf(r)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM transaction_reviews').get()).toEqual({ n: 0 });
    expect(stageOf(db, r, { today: TODAY }).stage).toBe('needs');
    // The total is the amount: the $30 rival is not a suggestion, and the $84 charge is.
    expect(rival).toBeGreaterThan(0);
    expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toEqual([paid]);

    db.prepare('UPDATE transactions SET category_id = 1, note = ? WHERE id = ?').run('by hand', paid);
    const items = savedItems(r);
    expect(attachReceipt(db, r, paid, { by: 'manual' })).toMatchObject({ ok: true });
    expect(matchOf(r)).toEqual({ t: paid, by: 'manual' });
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(matchOf(r)).toBeUndefined();
    expect(evidenceOf(r)).toBeUndefined();
    expect(savedItems(r)).toEqual(items);
    expect(db.prepare('SELECT category_id AS c, note FROM transactions WHERE id = ?').get(paid)).toEqual({ c: 1, note: 'by hand' });
  });

  it('reads an $84 recognized Visa whose digits only the AI supplied (2222) beside the true 1111 charge and a wrong 2222 charge: both are offered, nothing links or learns, and the true-only control shows the card match', () => {
    const real = account('Sample Visa', '1111');
    const other = account('Other Visa', '2222');
    const right = charge(real, '2026-12-19', 84, 'SAMPLE TACOS');
    const wrong = charge(other, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA 84.00']);
    expect(db.prepare('SELECT tender, card_brand AS b FROM receipts WHERE id = ?').get(r)).toMatchObject({ tender: 'card' });
    db.prepare("UPDATE receipts SET card_last_four = '2222' WHERE id = ?").run(r);
    aiDigits(r);
    addItems(r);
    const found = suggestionsFor(db, r, { today: TODAY });
    expect(found.map((c) => c.transactionId).sort()).toEqual([right, wrong].sort());
    expect(found.every((c) => c.card === 'unknown')).toBe(true);
    expect(stageOf(db, r, { today: TODAY })).toMatchObject({ stage: 'needs', reason: 'pick' });
    expect(matchOf(r)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });

    const items = savedItems(r);
    expect(attachReceipt(db, r, right, { by: 'manual' })).toMatchObject({ ok: true });
    expect(evidenceOf(r)).toBeUndefined();
    expect(confirmReceiptMatch(db, r, 1)).toBe(true);
    expect(evidenceOf(r)).toBeUndefined();
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
    expect(linkedCardClue(db, r)).toMatchObject({ clue: 'unknown', how: null });
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(savedItems(r)).toEqual(items);

    // Control: the same slip with digits the built-in reader saw is a card match on the true charge only.
    db.prepare('DELETE FROM receipts').run();
    const control = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
    const seen = suggestionsFor(db, control, { today: TODAY });
    expect(seen.find((c) => c.transactionId === right)).toMatchObject({ card: 'match', store: true });
    expect(seen.find((c) => c.transactionId === wrong)).toMatchObject({ card: 'conflict' });
  });

  it('does not let a stored evidence row for AI-only digits refuse, teach or show strength: Not this card changes nothing and the charge stays linked', () => {
    const visa = account('Sample Visa', '1111');
    const other = account('Other Visa');
    const t = charge(visa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '2222' });
    aiDigits(r);
    legacy(r, t);
    // What the previous version could leave behind: Looks right on a guess stored it as confirmed.
    db.prepare("DELETE FROM receipt_card_evidence WHERE receipt_id = ?").run(r);
    db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, brand, how) VALUES (?, ?, '2222', 'VISA', 'confirmed')").run(r, visa);
    expect(linkedCardClue(db, r)).toMatchObject({ clue: 'unknown', how: null });
    expect(clue('2222', other)).toBe('new');
    expect(rejectCardLink(db, r, { accountId: other })).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_refusals').get()).toEqual({ n: 0 });
    expect(matchOf(r)).toEqual({ t, by: 'auto' });
    expect(evidenceOf(r)).toMatchObject({ a: visa, d: '2222', how: 'confirmed' }); // history is kept, only ignored
  });

  it('does not revive a Looks right made on guessed digits when a reread later reads the same number, and shows no learning notice for them', () => {
    const visa = account('Sample Visa', '1111');
    const t = charge(visa, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '2222' });
    aiDigits(r);
    legacy(r, t);
    // What the previous version stored when a person pressed Looks right on a guess.
    db.prepare("INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, brand, how) VALUES (?, ?, '2222', NULL, 'auto')").run(r, visa);
    db.prepare("UPDATE receipt_matches SET card_decision = 'confirmed', card_decision_digits = '2222' WHERE receipt_id = ?").run(r);
    expect(linkedCardClue(db, r)).toMatchObject({ how: null });
    expect(pendingLooks(db)).toMatchObject([{ receiptId: r, noted: null }]);

    resetReading(db, r);
    db.prepare("UPDATE receipts SET card_last_four = '2222' WHERE id = ?").run(r); // the reread's built-in reader sees the same number
    refreshEvidence(db, r);
    expect(evidenceOf(r)).toBeUndefined();
    expect(matchOf(r)).toEqual({ t, by: 'auto' });
    expect(unmatchReceipt(db, r)).toBe(true);

    // A genuine built-in number keeps both its notice and its restored decision.
    const t2 = charge(visa, '2026-12-18', 12, 'SAMPLE TACOS');
    const real = receipt({ digits: '3333', date: '2026-12-18', total: 12 });
    legacy(real, t2);
    expect(pendingLooks(db)).toMatchObject([{ receiptId: real, noted: { lastFour: '3333' } }]);
  });

  it('keeps a picked receipt\'s stored brand through a reread or save, and takes the receipt\'s brand only when a person types or picks afresh', () => {
    const visa = account('Sample Visa', '1111');
    const t = charge(visa, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '1111', brand: null });
    attachReceipt(db, r, t, { by: 'manual' });
    expect((db.prepare('SELECT brand FROM receipt_card_evidence WHERE receipt_id = ?').get(r) as { brand: string | null }).brand).toBeNull();
    db.prepare("UPDATE receipts SET card_brand = 'VISA' WHERE id = ?").run(r); // a reread read a brand nobody confirmed
    refreshEvidence(db, r);
    expect(db.prepare('SELECT brand, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ brand: null, how: 'picked' });
    refreshEvidence(db, r, { typedEdit: true });
    expect(db.prepare('SELECT brand, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ brand: 'VISA', how: 'typed' });
    expect(confirmReceiptMatch(db, r, 1)).toBe(true);
    expect(evidenceOf(r)).toMatchObject({ how: 'confirmed' });
  });

  it('keeps a normal single-payment receipt waiting for a pick too', () => {
    const visa = account('Sample Visa', '1111');
    const t = charge(visa, '2026-12-19', 84, 'SAMPLE TACOS');
    const r = readSlip('2026-12-19', ['TACO 84.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00']);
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
    legacy(r, t);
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

  it('keeps an Undo: the undone charge is suggested again and a person can still pick it', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null });
    legacy(r, t);
    expect(unmatchReceipt(db, r)).toBe(true);
    expect(suggestionsFor(db, r).map((c) => c.transactionId)).toEqual([t]);
    expect(attachReceipt(db, r, t, { by: 'manual' })).toMatchObject({ ok: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_match_rejections').get()).toEqual({ n: 0 });
  });

  it('keeps an earlier-version match on a charge that already has someone else\'s open Review item, leaves that item alone, and still offers Undo', () => {
    const a = account('Sample Checking', null);
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note) VALUES (?, 'open', 'manual', 'Check this one')").run(t);
    const r = receipt({ digits: '6650' });
    legacy(r, t);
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
      legacy(r, t);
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
    legacy(r, t);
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

  it('leaves a resolved household Review row alone on an earlier-version match, and still offers Undo', () => {
    const a = account('Sample Checking');
    const t = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    categorize(t);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, status, reason, note, flagged_by) VALUES (?, 'resolved', 'manual', 'Checked with the bank', 1)").run(t);
    const r = receipt({ digits: null, date: '2026-12-19' });
    legacy(r, t);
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

  it('upgrades an earlier-version observation when a person types the same digits', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650', date: '2026-12-19' });
    legacy(r, t);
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
    legacy(r, t);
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
    legacy(other, t2);
    rejectCardLink(db, other, { accountId: null });
    refreshEvidence(db, other);
    expect(evidenceOf(other)).toBeUndefined();
    expect(t2).toBeGreaterThan(0);
  });

  it('withdraws what a match learned from digits a reread discards, and keeps digits a person typed', () => {
    const john = account("John's Visa", '4416');
    const tRead = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const read = receipt({ digits: '6650' });
    legacy(read, tRead);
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
    legacy(r, t);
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
    legacy(r, t);
    releaseReceiptLink(db, r, 1);
    db.prepare('DELETE FROM receipts WHERE id = ?').run(r);
    expect(openReview(t)?.status).toBe('resolved');
    expect(db.prepare('SELECT COUNT(*) AS n FROM receipt_card_evidence').get()).toEqual({ n: 0 });
  });

  it('puts a receipt paid in cash in Needs you', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: null, tender: 'cash' });
    expect(stageOf(db, r, { today: TODAY })).toEqual({ stage: 'needs', reason: 'paid_cash' });
  });

  it('suggests only money coming in for a refund printed with a negative total', () => {
    const a = account('Sample Checking');
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const r = receipt({ total: -25.7, digits: null });
    expect(suggestionsFor(db, r, { today: TODAY }).map((c) => c.transactionId)).toEqual([back]);
  });

  it('suggests a plausible adjusted amount or a tip and lists the receipt in Needs you', () => {
    const a = account('Sample Checking');
    const held = charge(a, '2026-12-19', 90.0, 'SAMPLE HOTEL');
    const hotel = receipt({ store: 'Sample Hotel', total: 100.0, digits: null });
    expect(suggestionsFor(db, hotel)).toMatchObject([{ transactionId: held, adjusted: true, tipSuggestion: false }]);
    expect(stageOf(db, hotel, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });

    const dinner = receipt({ store: 'Sample Grill', total: 40.0, tip: 0, digits: null, date: '2026-12-10' });
    const posted = charge(a, '2026-12-11', 48.0, 'SAMPLE GRILL');
    expect(suggestionsFor(db, dinner)).toMatchObject([{ transactionId: posted, tipSuggestion: true }]);
    expect(stageOf(db, dinner, { today: TODAY })).toEqual({ stage: 'needs', reason: 'pick' });

    const far = charge(a, '2026-12-19', 140.0, 'SAMPLE HOTEL');
    expect(suggestionsFor(db, hotel).map((c) => c.transactionId)).not.toContain(far);
  });

  it('suggests, however the tip line is filled in, the charge from the total up', () => {
    const a = account('Sample Checking');
    const exact = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const tipped = charge(a, '2026-12-19', 31.0, 'SAMPLE TACOS');
    for (const fields of [{ tip: 0 }, { tip: 0, cardCharge: 25.7 }, { tip: 4 }]) {
      const r = receipt({ digits: null, ...fields });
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

  it('flags a second photo of an already matched purchase', () => {
    const a = account('Sample Checking');
    const firstCharge = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const first = receipt({ digits: null });
    legacy(first, firstCharge);
    const second = receipt({ digits: null, store: 'SAMPLE TACOS' });
    charge(a, '2026-12-20', 25.7, 'SAMPLE TACOS');
    expect(stageOf(db, second, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });

    const different = receipt({ digits: null, store: 'Sample Hardware', total: 12.0 });
    charge(a, '2026-12-19', 12.0, 'SAMPLE HARDWARE');
    expect(stageOf(db, different, { today: TODAY }).reason).toBe('pick');
  });

  it('flags two photos of one purchase before any charge posts, and once one charge arrives, but not two different cards', () => {
    const a = account('Sample Checking');
    const first = receipt({ digits: null });
    const second = receipt({ digits: null, store: 'SAMPLE TACOS' });
    expect(stageOf(db, first, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });
    charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    expect(stageOf(db, second, { today: TODAY })).toEqual({ stage: 'needs', reason: 'possible_duplicate' });

    // The same store, day and amount on a clearly different card is a different purchase.
    db.prepare('DELETE FROM receipts').run();
    const mine = receipt({ digits: '1111' });
    const yours = receipt({ digits: '2222' });
    expect(stageOf(db, mine, { today: TODAY }).reason).not.toBe('possible_duplicate');
    expect(stageOf(db, yours, { today: TODAY }).reason).not.toBe('possible_duplicate');
  });

  it('keeps "a card not in Ledger" through Looks right and rereads, and teaches no account', () => {
    const john = account("John's Visa", '4416');
    const tNot = charge(john, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const r = receipt({ digits: '6650' });
    legacy(r, tNot);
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
    // The brand recorded with the person's decision for the unchanged number survives the reset; a brand the reread finds later is not imported.
    expect((db.prepare('SELECT brand FROM receipt_card_evidence WHERE receipt_id = ?').get(typed) as { brand: string | null }).brand).toBe('VISA');
    db.prepare("UPDATE receipts SET card_last_four = '4416', card_brand = 'MASTERCARD' WHERE id = ?").run(typed);
    refreshEvidence(db, typed);
    expect(db.prepare('SELECT brand, how FROM receipt_card_evidence WHERE receipt_id = ?').get(typed)).toEqual({ brand: 'VISA', how: 'typed' });

    const t3 = charge(john, '2026-12-11', 9.0, 'POS 3');
    const plain = receipt({ digits: '4416', typedDigits: true, brand: null, date: '2026-12-11', total: 9.0 });
    attachReceipt(db, plain, t3, { by: 'manual' });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardBrand', 'builtin')").run(plain);
    resetReading(db, plain);
    db.prepare("UPDATE receipts SET card_last_four = '4416', card_brand = 'VISA' WHERE id = ?").run(plain);
    refreshEvidence(db, plain);
    expect((db.prepare('SELECT brand FROM receipt_card_evidence WHERE receipt_id = ?').get(plain) as { brand: string | null }).brand).toBeNull();
  });

  it('keeps a picked receipt\'s brand through a reset when the built-in reader reads the same number again, and a newly read brand is not imported', () => {
    const john = account("John's Visa", '4416');
    const t = charge(john, '2026-12-19', 25.7, 'POS 8841');
    const r = receipt({ digits: '6650', brand: 'VISA' });
    attachReceipt(db, r, t, { by: 'manual' });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(r);
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardBrand', 'builtin')").run(r);
    resetReading(db, r);
    expect(clue('6650', john)).toBe('new'); // while the reread waits, the number teaches nothing
    refreshEvidence(db, r); // a note or item save while the reread waits
    expect(clue('6650', john)).toBe('new');
    db.prepare("UPDATE receipts SET card_last_four = '6650', card_brand = 'MASTERCARD' WHERE id = ?").run(r);
    refreshEvidence(db, r);
    expect(db.prepare('SELECT brand, how FROM receipt_card_evidence WHERE receipt_id = ?').get(r)).toEqual({ brand: 'VISA', how: 'picked' });
    expect(clue('6650', john)).toBe('match');

    const t2 = charge(john, '2026-12-10', 8.0, 'POS 1');
    const plain = receipt({ digits: '7777', brand: null, date: '2026-12-10', total: 8.0 });
    attachReceipt(db, plain, t2, { by: 'manual' });
    db.prepare("INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'cardLastFour', 'builtin')").run(plain);
    resetReading(db, plain);
    db.prepare("UPDATE receipts SET card_last_four = '7777', card_brand = 'VISA' WHERE id = ?").run(plain);
    refreshEvidence(db, plain);
    expect((db.prepare('SELECT brand FROM receipt_card_evidence WHERE receipt_id = ?').get(plain) as { brand: string | null }).brand).toBeNull();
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
  });

  it('suggests a sale only money out and a refund only money in, of the same amount, store and card', () => {
    const a = account('Sample Checking', '6650');
    const out = charge(a, '2026-12-19', 25.7, 'SAMPLE TACOS');
    const back = charge(a, '2026-12-19', -25.7, 'SAMPLE TACOS');
    const sale = receipt({ date: '2026-12-19' });
    const refund = receipt({ date: '2026-12-19', refund: true });
    expect(suggestionsFor(db, sale).map((c) => c.transactionId)).toEqual([out]);
    expect(suggestionsFor(db, refund).map((c) => c.transactionId)).toEqual([back]);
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

