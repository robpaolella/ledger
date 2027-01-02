import type Database from 'better-sqlite3';

/**
 * Which card numbers belong to which account, learned from receipts (LEDG-49).
 *
 * Bank sync sends no card number, and a phone's wallet prints its own device number for the same
 * card, so a number Ledger has never seen is the normal case, not a warning. A receipt's digits
 * therefore compare four ways against an account:
 *   match    - the account's typed last four, or a number trusted for it
 *   conflict - the digits are typed or trusted only for other accounts
 *   new      - on no account, or only noted by one automatic match
 *   unknown  - unreadable
 * Only `conflict` contradicts a match.
 *
 * A number is trusted for an account when it is that account's typed last four, a number a person
 * added in storage's account_card_numbers, evidence from a pick, a "Looks right" or typed digits,
 * or evidence from two different receipts that matched the account automatically. Trust is always
 * recomputed from the evidence rows, so undoing the match that taught a number forgets it.
 */
export type CardClue = 'match' | 'conflict' | 'new' | 'unknown';
export type EvidenceHow = 'auto' | 'picked' | 'confirmed' | 'typed';

export interface CardBook {
  /** digits -> accounts that trust them */
  trusted: Map<string, Set<number>>;
  /** digits -> accounts with a single automatic observation, not yet trusted */
  noted: Map<string, Set<number>>;
  /** account -> card brands seen on receipts matched through a trusted number */
  brands: Map<number, Set<string>>;
  /** "accountId:digits" refused with Not this card */
  refused: Set<string>;
}

const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const set = map.get(key) ?? new Set<V>();
  set.add(value);
  map.set(key, set);
};

/**
 * Read every number Ledger knows. `exceptReceipt` leaves one receipt's own evidence out, so a
 * matched receipt can be shown as it looked before it taught anything.
 */
/** SQL: the receipt aliased `alias` has card digits that only the optional AI model supplied, which stay a hint and are never saved or shown as verified. */
export const aiDigitsOnly = (alias: string): string =>
  `EXISTS (SELECT 1 FROM receipt_fields f WHERE f.receipt_id = ${alias}.id AND f.name = 'cardLastFour' AND f.source = 'ai')`;

export function loadCardBook(sqlite: Database.Database, exceptReceipt: number | null = null): CardBook {
  const book: CardBook = { trusted: new Map(), noted: new Map(), brands: new Map(), refused: new Set() };
  for (const a of sqlite.prepare("SELECT id, last_four FROM accounts WHERE last_four GLOB '[0-9][0-9][0-9][0-9]'").all() as { id: number; last_four: string }[]) {
    add(book.trusted, a.last_four, a.id);
  }
  for (const n of sqlite.prepare('SELECT account_id, last_four FROM account_card_numbers').all() as { account_id: number; last_four: string }[]) {
    add(book.trusted, n.last_four, n.account_id);
  }
  // Digits only the AI model supplied are a hint: evidence an earlier version stored for them teaches nothing here. Evidence whose receipt no longer carries its digits (a reset waiting for the reread) is dormant until they come back.
  const evidence = sqlite.prepare(`
    SELECT e.receipt_id, e.account_id, e.last_four, e.brand, e.how FROM receipt_card_evidence e JOIN receipts rc ON rc.id = e.receipt_id
    WHERE e.receipt_id IS NOT ? AND rc.card_last_four IS e.last_four AND NOT ${aiDigitsOnly('rc')}`)
    .all(exceptReceipt) as { receipt_id: number; account_id: number; last_four: string; brand: string | null; how: EvidenceHow }[];
  const autoCount = new Map<string, number>();
  for (const e of evidence) {
    if (e.how === 'auto') autoCount.set(`${e.account_id}:${e.last_four}`, (autoCount.get(`${e.account_id}:${e.last_four}`) ?? 0) + 1);
    else add(book.trusted, e.last_four, e.account_id);
  }
  for (const [key, count] of autoCount) {
    const [account, digits] = key.split(':');
    if (count >= 2) add(book.trusted, digits, Number(account)); else add(book.noted, digits, Number(account));
  }
  for (const e of evidence) {
    if (e.brand && book.trusted.get(e.last_four)?.has(e.account_id)) add(book.brands, e.account_id, e.brand);
  }
  for (const r of sqlite.prepare('SELECT account_id, last_four FROM receipt_card_refusals').all() as { account_id: number; last_four: string }[]) {
    book.refused.add(`${r.account_id}:${r.last_four}`);
  }
  return book;
}

export function cardClue(book: CardBook, digits: string | null, accountId: number): CardClue {
  if (!digits || !/^\d{4}$/.test(digits)) return 'unknown';
  const owners = book.trusted.get(digits);
  if (!owners) return 'new';
  return owners.has(accountId) ? 'match' : 'conflict';
}

/**
 * Write what a match taught: which digits this receipt printed for which account, and how the
 * match was made. An automatic match never records digits already trusted for a different
 * account, nor digits refused for this one; a person's pick may, which then narrows the number to
 * every account that trusts it. A person's pick also lifts an earlier refusal of the same digits.
 * Returns whether a row was written.
 */
export function recordEvidence(
  sqlite: Database.Database,
  input: { receiptId: number; accountId: number; digits: string | null; brand: string | null; how: EvidenceHow; liftRefusal?: boolean },
): boolean {
  const { receiptId, accountId, digits, brand, how, liftRefusal = true } = input;
  sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(receiptId);
  if (!digits || !/^\d{4}$/.test(digits)) return false;
  if (how === 'auto') {
    const book = loadCardBook(sqlite, receiptId);
    const elsewhere = [...(book.trusted.get(digits) ?? [])].some((a) => a !== accountId);
    if (elsewhere || book.refused.has(`${accountId}:${digits}`)) return false;
  } else if (liftRefusal) {
    sqlite.prepare('DELETE FROM receipt_card_refusals WHERE account_id = ? AND last_four = ?').run(accountId, digits);
  }
  sqlite.prepare('INSERT INTO receipt_card_evidence (receipt_id, account_id, last_four, brand, how) VALUES (?, ?, ?, ?, ?)')
    .run(receiptId, accountId, digits, brand, how);
  return true;
}
