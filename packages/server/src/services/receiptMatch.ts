import type Database from 'better-sqlite3';
import { getConfig } from './appConfig.js';
import { normalizeMerchantName } from './merchantNormalize.js';
import { flagReview, defaultAssigneeForTxn, resolveReview } from './reviews.js';
import { cardClue, loadCardBook, recordEvidence, type CardBook, type CardClue, type EvidenceHow } from './receiptCards.js';

/**
 * Match receipts to posted bank charges (LEDG-41, amended by LEDG-49).
 *
 * A charge is a candidate when it is dated from one day before to five days after the receipt and
 * equals what the card paid to the cent (the card's tender line when several payments were used,
 * else the total). A receipt attaches by itself only when exactly one charge agrees on amount and
 * date plus the card (digits match) or the store, nothing contradicts it (only a conflicting card
 * does), no other charge is as good, and no other waiting receipt fits that charge as well. Never
 * on amount alone. Everything else is a suggestion for a person.
 *
 * Matching writes a link and the card evidence only. It never changes a category or split, so
 * undoing a match here puts nothing back; the snapshot in before_json is for the splitting step.
 */

export const MATCH_AUTO_KEY = 'receipts.match_auto';
const WINDOW_BEFORE_DAYS = 1;
const WINDOW_AFTER_DAYS = 5;
/** A receipt with a tip line may post higher than its total: suggest up to this far above it. */
const TIP_ALLOWANCE = 1.3;
/** After this long with no charge a receipt moves to "needs you" (it keeps looking for the next period). */
export const NO_CHARGE_YET_DAYS = 14;
export const LOOK_FOR_DAYS = 60;
const AMOUNT_EPS = 0.005;

export const autoMatchOn = (sqlite: Database.Database): boolean => getConfig(sqlite, MATCH_AUTO_KEY) !== '0';

const DAY = 86_400_000;
const dayNumber = (ymd: string): number => Math.floor(Date.parse(`${ymd}T00:00:00Z`) / DAY);
const ymdOf = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);
const localToday = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ── Store names ────────────────────────────────────────────────────────────────────────────────

/**
 * Wallet purchases reach the statement as "AplPay TARGET" or "GglPay TST* TACOS". Ledger's shared
 * merchant cleanup keeps those prefixes; until it learns to drop them, matching strips them here
 * and nowhere else.
 */
const WALLET_PREFIX = /^\s*(?:apl\s?pay|ggl\s?pay)\b[\s*:-]*/i;
const WALLET_MARK = /\b(?:apl\s?pay|ggl\s?pay)\b/i;
export const stripWalletPrefix = (text: string): string => text.replace(WALLET_PREFIX, '');
export const hasWalletMark = (text: string): boolean => WALLET_MARK.test(text);

const FILLER = new Set(['inc', 'llc', 'co', 'corp', 'the', 'and', 'com', 'www', 'store', 'stores', 'usa', 'us']);
function storeTokens(text: string | null | undefined): Set<string> {
  if (!text) return new Set();
  const cleaned = normalizeMerchantName(stripWalletPrefix(text)).toLowerCase();
  return new Set(cleaned.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !FILLER.has(t)));
}

/** One name's words all appear in the other's (either way round), and they are not trivially short. */
export function storesAgree(receiptStore: string | null, bankTexts: (string | null | undefined)[]): boolean {
  const a = storeTokens(receiptStore);
  if (!a.size) return false;
  for (const text of bankTexts) {
    const b = storeTokens(text);
    if (!b.size) continue;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    if ([...small].every((t) => large.has(t)) && [...small].join('').length >= 4) return true;
  }
  return false;
}

// ── Candidates ─────────────────────────────────────────────────────────────────────────────────

export interface ReceiptRow {
  id: number; state: string; read_status: string; store_name: string | null; purchase_date: string | null;
  total: number | null; tip: number | null; card_charge: number | null; card_last_four: string | null;
  card_brand: string | null; wallet: string | null; is_refund: number; created_at: string;
}

interface TxnRow {
  id: number; account_id: number; date: string; amount: number; description: string; bank_description: string | null; merchant: string | null;
}

export interface Candidate {
  transactionId: number;
  accountId: number;
  date: string;
  amount: number;
  /** Charge differs from the receipt's amount but sits within the tip allowance; never automatic. */
  tipSuggestion: boolean;
  card: CardClue;
  store: boolean;
  /** Bank text and receipt both say the phone paid; breaks ties only. */
  walletHint: boolean;
  /** The receipt's card brand is one already learned for this account; breaks ties only. */
  brandHint: boolean;
  /** Amount and date agree plus the card or the store, and the card does not conflict. */
  eligible: boolean;
}

const amountOf = (r: ReceiptRow): number | null => r.card_charge ?? r.total;
const isMatchable = (r: ReceiptRow): boolean =>
  r.state === 'open' && (r.read_status === 'read' || r.read_status === 'typed') && amountOf(r) !== null && r.purchase_date !== null;

const bankTexts = (t: TxnRow): string[] => [t.merchant ?? '', t.description, t.bank_description ?? ''];

function candidatesFor(sqlite: Database.Database, r: ReceiptRow, book: CardBook, includeTips: boolean): Candidate[] {
  const amount = amountOf(r);
  if (amount === null || !r.purchase_date) return [];
  const day = dayNumber(r.purchase_date);
  const rows = sqlite.prepare(`
    SELECT t.id, t.account_id, t.date, t.amount, t.description, t.bank_description, m.name AS merchant
    FROM transactions t
    LEFT JOIN merchants m ON m.id = t.merchant_id
    WHERE t.date >= ? AND t.date <= ?
      AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.transaction_id = t.id)
  `).all(ymdOf(day - WINDOW_BEFORE_DAYS), ymdOf(day + WINDOW_AFTER_DAYS)) as TxnRow[];

  const refund = r.is_refund === 1;
  const out: Candidate[] = [];
  for (const t of rows) {
    if (refund ? t.amount >= 0 : t.amount <= 0) continue;
    const size = Math.abs(t.amount);
    const exact = Math.abs(size - amount) <= AMOUNT_EPS;
    const tipSuggestion = !exact && includeTips && r.tip !== null && !refund && size > amount && size <= amount * TIP_ALLOWANCE + AMOUNT_EPS;
    if (!exact && !tipSuggestion) continue;
    const texts = bankTexts(t);
    const card = cardClue(book, r.card_last_four, t.account_id);
    const store = storesAgree(r.store_name, texts);
    const walletHint = !!r.wallet && texts.some(hasWalletMark);
    const brandHint = !!r.card_brand && (book.brands.get(t.account_id)?.has(r.card_brand) ?? false);
    out.push({
      transactionId: t.id, accountId: t.account_id, date: t.date, amount: t.amount, tipSuggestion, card, store, walletHint, brandHint,
      eligible: exact && card !== 'conflict' && (card === 'match' || store),
    });
  }
  return out;
}

const quality = (c: Candidate): number => (c.card === 'match' ? 1 : 0) + (c.store ? 1 : 0);
const hints = (c: Candidate): number => (c.walletHint ? 1 : 0) + (c.brandHint ? 1 : 0);

/** The single best eligible charge, or null when there is none or another is as good (hints break only an equal tie). */
function bestOf(cands: Candidate[]): Candidate | null {
  const eligible = cands.filter((c) => c.eligible);
  if (!eligible.length) return null;
  const top = Math.max(...eligible.map(quality));
  let best = eligible.filter((c) => quality(c) === top);
  if (best.length > 1) {
    const topHints = Math.max(...best.map(hints));
    best = topHints > 0 ? best.filter((c) => hints(c) === topHints) : best;
  }
  return best.length === 1 ? best[0] : null;
}

const receiptRow = (sqlite: Database.Database, id: number): ReceiptRow | undefined =>
  sqlite.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as ReceiptRow | undefined;

/** Everything a person is shown when a receipt waits: every charge that fits, with its clues. */
export function suggestionsFor(sqlite: Database.Database, receiptId: number): Candidate[] {
  const r = receiptRow(sqlite, receiptId);
  if (!r) return [];
  const book = loadCardBook(sqlite, receiptId);
  return candidatesFor(sqlite, r, book, true).sort((a, b) =>
    Number(a.tipSuggestion) - Number(b.tipSuggestion) || quality(b) - quality(a) || a.date.localeCompare(b.date) || a.transactionId - b.transactionId);
}

/** The charge this receipt would attach to by itself now, and why not when none (used by the run and by tests). */
function autoPick(sqlite: Database.Database, r: ReceiptRow): Candidate | null {
  const book = loadCardBook(sqlite, r.id);
  const pick = bestOf(candidatesFor(sqlite, r, book, false));
  if (!pick) return null;
  // Both ways: the charge must not fit another waiting receipt as well.
  const others = sqlite.prepare(`
    SELECT r.* FROM receipts r
    WHERE r.id != ? AND r.state = 'open' AND r.purchase_date IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.receipt_id = r.id)
  `).all(r.id) as ReceiptRow[];
  const pickQuality = quality(pick);
  for (const o of others) {
    if (!isMatchable(o)) continue;
    const rival = candidatesFor(sqlite, o, loadCardBook(sqlite, o.id), false).find((c) => c.transactionId === pick.transactionId && c.eligible);
    if (rival && quality(rival) >= pickQuality) return null;
  }
  return pick;
}

// ── Linking ────────────────────────────────────────────────────────────────────────────────────

interface Snapshot { categoryId: number | null; categorizeConfidence: number | null; categorizeSource: string | null; note: string | null;
  splits: { categoryId: number; amount: number; merchantId: number | null; note: string | null }[] }

function snapshot(sqlite: Database.Database, txnId: number): Snapshot {
  const t = sqlite.prepare('SELECT category_id, categorize_confidence, categorize_source, note FROM transactions WHERE id = ?').get(txnId) as
    { category_id: number | null; categorize_confidence: number | null; categorize_source: string | null; note: string | null };
  const splits = sqlite.prepare('SELECT category_id, amount, merchant_id, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(txnId) as
    { category_id: number; amount: number; merchant_id: number | null; note: string | null }[];
  return {
    categoryId: t.category_id, categorizeConfidence: t.categorize_confidence, categorizeSource: t.categorize_source, note: t.note,
    splits: splits.map((s) => ({ categoryId: s.category_id, amount: s.amount, merchantId: s.merchant_id, note: s.note })),
  };
}

function chargeTexts(sqlite: Database.Database, txnId: number): string[] {
  const t = sqlite.prepare(`
    SELECT t.description, t.bank_description, m.name AS merchant FROM transactions t LEFT JOIN merchants m ON m.id = t.merchant_id WHERE t.id = ?
  `).get(txnId) as { description: string; bank_description: string | null; merchant: string | null };
  return [t.merchant ?? '', t.description, t.bank_description ?? ''];
}

export type AttachResult = { ok: true; noted: boolean } | { ok: false; reason: 'receipt_missing' | 'transaction_missing' | 'receipt_matched' | 'transaction_matched' };

/** The Review note an automatic match leaves; Undo and Looks right close only an item that still says it. */
const AUTO_NOTE = 'matched by itself';
const dollars = (n: number): string => n.toFixed(2);

/**
 * Link a receipt to a charge and record what the match taught about the card. A person's pick may
 * differ in amount (the difference is kept with the clues); an automatic match never does.
 */
export function attachReceipt(
  sqlite: Database.Database,
  receiptId: number,
  txnId: number,
  opts: { by: 'auto' | 'manual' },
): AttachResult {
  return sqlite.transaction((): AttachResult => {
    const r = receiptRow(sqlite, receiptId);
    if (!r) return { ok: false, reason: 'receipt_missing' };
    const t = sqlite.prepare('SELECT id, account_id, date, amount, description FROM transactions WHERE id = ?').get(txnId) as
      { id: number; account_id: number; date: string; amount: number; description: string } | undefined;
    if (!t) return { ok: false, reason: 'transaction_missing' };
    if (sqlite.prepare('SELECT 1 FROM receipt_matches WHERE receipt_id = ?').get(receiptId)) return { ok: false, reason: 'receipt_matched' };
    if (sqlite.prepare('SELECT 1 FROM receipt_matches WHERE transaction_id = ?').get(txnId)) return { ok: false, reason: 'transaction_matched' };

    const book = loadCardBook(sqlite, receiptId);
    const card = cardClue(book, r.card_last_four, t.account_id);
    const amount = amountOf(r);
    const clues = {
      amount: amount !== null && Math.abs(Math.abs(t.amount) - amount) <= AMOUNT_EPS ? 'match' : 'differs',
      amountDifference: amount === null ? null : Math.round((Math.abs(t.amount) - amount) * 100) / 100,
      dateDays: r.purchase_date ? dayNumber(t.date) - dayNumber(r.purchase_date) : null,
      card,
      store: storesAgree(r.store_name, chargeTexts(sqlite, txnId)),
    };
    sqlite.prepare(`
      INSERT INTO receipt_matches (receipt_id, transaction_id, matched_by, confidence, clues_json, before_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(receiptId, txnId, opts.by, opts.by === 'auto' ? 0.9 : 1, JSON.stringify(clues), JSON.stringify(snapshot(sqlite, txnId)));
    sqlite.prepare("UPDATE receipts SET state = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(receiptId);

    const typedDigits = !!sqlite.prepare("SELECT 1 FROM receipt_fields WHERE receipt_id = ? AND name = 'cardLastFour' AND source = 'typed'").get(receiptId);
    const how: EvidenceHow = opts.by === 'auto' ? 'auto' : typedDigits ? 'typed' : 'picked';
    const wasNew = card === 'new';
    const recorded = recordEvidence(sqlite, { receiptId, accountId: t.account_id, digits: r.card_last_four, brand: r.card_brand, how });
    const noted = recorded && wasNew;

    if (opts.by === 'auto') {
      const open = sqlite.prepare("SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(txnId);
      if (!open) {
        const account = sqlite.prepare('SELECT name FROM accounts WHERE id = ?').get(t.account_id) as { name: string };
        const parts = [`Receipt${r.store_name ? ` from ${r.store_name}` : ''} ($${dollars(Math.abs(t.amount))}) ${AUTO_NOTE}.`];
        if (noted) parts.push(`Noted ····${r.card_last_four} for ${account.name}.`);
        flagReview(sqlite, { txnId, reason: 'manual', assigneeId: defaultAssigneeForTxn(sqlite, txnId), note: parts.join(' ') });
      }
    }
    return { ok: true, noted };
  })();
}

/** Unmatch (also Undo, Change match): the link goes, and the trigger forgets what only it taught. */
export function unmatchReceipt(sqlite: Database.Database, receiptId: number, opts: { userId?: number | null } = {}): boolean {
  return sqlite.transaction(() => {
    const m = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { transaction_id: number } | undefined;
    if (!m) return false;
    sqlite.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(receiptId);
    closeReceiptReview(sqlite, m.transaction_id, opts.userId ?? null);
    sqlite.prepare('UPDATE receipts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(receiptId);
    return true;
  })();
}

/** A person's "Looks right": the receipt's number is now trusted for this account, and the Review item closes. */
export function confirmReceiptMatch(sqlite: Database.Database, receiptId: number, userId: number | null): boolean {
  return sqlite.transaction(() => {
    const m = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { transaction_id: number } | undefined;
    const r = receiptRow(sqlite, receiptId);
    if (!m || !r) return false;
    const t = sqlite.prepare('SELECT account_id FROM transactions WHERE id = ?').get(m.transaction_id) as { account_id: number };
    recordEvidence(sqlite, { receiptId, accountId: t.account_id, digits: r.card_last_four, brand: r.card_brand, how: 'confirmed' });
    sqlite.prepare("UPDATE receipt_matches SET matched_by = 'manual' WHERE receipt_id = ? AND matched_by = 'auto'").run(receiptId);
    closeReceiptReview(sqlite, m.transaction_id, userId);
    return true;
  })();
}

/**
 * "Not this card": the receipt's number does not belong to the account it was linked to. The link
 * to the charge stays and the transaction is untouched. Automatic matching never relearns the
 * number for that account; with `accountId` a person says which account it belongs to instead.
 */
export function rejectCardLink(sqlite: Database.Database, receiptId: number, opts: { accountId: number | null }): boolean {
  return sqlite.transaction(() => {
    const e = sqlite.prepare('SELECT account_id, last_four FROM receipt_card_evidence WHERE receipt_id = ?').get(receiptId) as { account_id: number; last_four: string } | undefined;
    const r = receiptRow(sqlite, receiptId);
    const m = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receiptId);
    if (!r || !m) return false;
    const digits = e?.last_four ?? r.card_last_four;
    if (!digits || !/^\d{4}$/.test(digits)) return false;
    const from = e?.account_id ?? (sqlite.prepare('SELECT t.account_id FROM receipt_matches rm JOIN transactions t ON t.id = rm.transaction_id WHERE rm.receipt_id = ?').get(receiptId) as { account_id: number }).account_id;
    sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(receiptId);
    sqlite.prepare('INSERT OR IGNORE INTO receipt_card_refusals (account_id, last_four) VALUES (?, ?)').run(from, digits);
    if (opts.accountId !== null) recordEvidence(sqlite, { receiptId, accountId: opts.accountId, digits, brand: r.card_brand, how: 'picked' });
    return true;
  })();
}

/** The receipt's digits or brand changed (a correction or a reread): what its match taught follows. */
export function refreshEvidence(sqlite: Database.Database, receiptId: number): void {
  sqlite.transaction(() => {
    const row = sqlite.prepare(`
      SELECT t.account_id, e.how FROM receipt_matches rm
      JOIN transactions t ON t.id = rm.transaction_id
      LEFT JOIN receipt_card_evidence e ON e.receipt_id = rm.receipt_id
      WHERE rm.receipt_id = ?
    `).get(receiptId) as { account_id: number; how: EvidenceHow | null } | undefined;
    const r = receiptRow(sqlite, receiptId);
    if (!row || !r) return;
    const refused = sqlite.prepare('SELECT 1 FROM receipt_card_refusals WHERE account_id = ? AND last_four = ?').get(row.account_id, r.card_last_four ?? '');
    const how = row.how ?? (refused ? null : 'auto');
    if (!how) return;
    recordEvidence(sqlite, { receiptId, accountId: row.account_id, digits: r.card_last_four, brand: r.card_brand, how });
  })();
}

/** Closes the Review item an automatic match opened, if it is still open. */
function closeReceiptReview(sqlite: Database.Database, txnId: number, userId: number | null): void {
  const open = sqlite.prepare("SELECT note FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(txnId) as { note: string | null } | undefined;
  if (open?.note?.startsWith('Receipt') && open.note.includes(AUTO_NOTE)) resolveReview(sqlite, { txnId, resolvedBy: userId });
}

// ── The run ────────────────────────────────────────────────────────────────────────────────────

export interface MatchRun { matched: number; checked: number }

/**
 * Attach every waiting receipt that clearly fits one posted charge. Safe to repeat. One receipt is
 * attached at a time and the rest re-judged, because what a match teaches about a card can settle
 * another receipt.
 */
export function runReceiptMatching(sqlite: Database.Database, opts: { today?: string } = {}): MatchRun {
  const result: MatchRun = { matched: 0, checked: 0 };
  if (!autoMatchOn(sqlite)) return result;
  const oldest = ymdOf(dayNumber(opts.today ?? localToday()) - LOOK_FOR_DAYS);
  const tried = new Set<number>();
  for (let again = true; again;) {
    again = false;
    const waiting = (sqlite.prepare(`
      SELECT r.* FROM receipts r
      WHERE r.state = 'open' AND r.purchase_date >= ?
        AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.receipt_id = r.id)
      ORDER BY r.id
    `).all(oldest) as ReceiptRow[]).filter(isMatchable);
    for (const r of waiting) {
      if (tried.has(r.id)) continue;
      result.checked++;
      const pick = autoPick(sqlite, r);
      if (!pick) continue;
      const done = attachReceipt(sqlite, r.id, pick.transactionId, { by: 'auto' });
      if (done.ok) { result.matched++; tried.add(r.id); again = true; break; }
    }
  }
  return result;
}

/** Called after reads, imports and syncs: a failure here must never fail the thing that called it. */
export function matchReceiptsQuietly(sqlite: Database.Database): void {
  try {
    runReceiptMatching(sqlite);
  } catch (err) {
    console.error('[receipts] matching failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * A receipt was read, corrected or put back in the inbox: what a match taught follows its digits,
 * and a waiting receipt gets another look. Never throws.
 */
export function receiptChangedQuietly(sqlite: Database.Database, receiptId: number): void {
  try {
    refreshEvidence(sqlite, receiptId);
  } catch (err) {
    console.error(`[receipts] updating card evidence for receipt ${receiptId} failed:`, err instanceof Error ? err.message : err);
  }
  matchReceiptsQuietly(sqlite);
}

// ── Where a receipt stands ──────────────────────────────────────────────────────────────────────

export type Stage = 'needs' | 'waiting' | 'matched' | 'aside';
export type StageReason = 'reading' | 'unreadable' | 'pick' | 'no_charge_yet' | 'waiting_for_bank' | null;

/** The inbox group a receipt belongs in and why, derived from the receipt and the charges now in Ledger. */
export function stageOf(sqlite: Database.Database, receiptId: number, today: string = localToday()): { stage: Stage; reason: StageReason } {
  const r = receiptRow(sqlite, receiptId);
  if (!r) return { stage: 'waiting', reason: null };
  if (sqlite.prepare('SELECT 1 FROM receipt_matches WHERE receipt_id = ?').get(receiptId)) return { stage: 'matched', reason: null };
  if (r.state !== 'open') return { stage: 'aside', reason: null };
  if (r.read_status === 'queued' || r.read_status === 'reading') return { stage: 'waiting', reason: 'reading' };
  if (!isMatchable(r)) return { stage: 'needs', reason: 'unreadable' };
  if (candidatesFor(sqlite, r, loadCardBook(sqlite, receiptId), true).some((c) => !c.tipSuggestion && c.card !== 'conflict')) return { stage: 'needs', reason: 'pick' };
  if (dayNumber(today) - dayNumber(r.purchase_date!) >= NO_CHARGE_YET_DAYS) return { stage: 'needs', reason: 'no_charge_yet' };
  return { stage: 'waiting', reason: 'waiting_for_bank' };
}

/** How the receipt's printed number compares with the account its charge belongs to, as it stood before this receipt taught anything. */
export function linkedCardClue(sqlite: Database.Database, receiptId: number): { clue: CardClue; accountId: number; accountName: string; how: EvidenceHow | null } | null {
  const row = sqlite.prepare(`
    SELECT t.account_id, a.name, r.card_last_four, e.how
    FROM receipt_matches rm
    JOIN receipts r ON r.id = rm.receipt_id
    JOIN transactions t ON t.id = rm.transaction_id
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN receipt_card_evidence e ON e.receipt_id = rm.receipt_id
    WHERE rm.receipt_id = ?
  `).get(receiptId) as { account_id: number; name: string; card_last_four: string | null; how: EvidenceHow | null } | undefined;
  if (!row) return null;
  return { clue: cardClue(loadCardBook(sqlite, receiptId), row.card_last_four, row.account_id), accountId: row.account_id, accountName: row.name, how: row.how };
}
