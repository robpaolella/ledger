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
/** Hotels, car rentals, fuel holds and foreign currency post a final amount near the receipt's: a suggestion within this share either way. */
const ADJUSTED_ALLOWANCE = 0.2;
/** After this long with no charge a receipt moves to "needs you" (it keeps looking for the next period). */
export const NO_CHARGE_YET_DAYS = 14;
export const LOOK_FOR_DAYS = 60;
const AMOUNT_EPS = 0.005;

/** LEDG-69 (captain's direction): every receipt waits for a person's pick, so the app never attaches by itself, whatever an older version stored in the old switch. */
export const autoMatchOn = (_sqlite: Database.Database): boolean => false;

/** Digits only the optional AI model supplied are a hint: they stay on the receipt but decide no clue, status or evidence, so a receipt that has them is read as having none. */
const withoutAiDigits = <T extends { id: number; card_last_four: string | null }>(sqlite: Database.Database, r: T): T =>
  r.card_last_four && sqlite.prepare("SELECT 1 FROM receipt_fields WHERE receipt_id = ? AND name = 'cardLastFour' AND source = 'ai'").get(r.id) ? { ...r, card_last_four: null } : r;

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
  card_brand: string | null; wallet: string | null; tender: string | null; is_refund: number; created_at: string;
}

interface TxnRow {
  id: number; account_id: number; date: string; amount: number; description: string; bank_description: string | null; merchant: string | null;
}

export interface Candidate {
  transactionId: number;
  accountId: number;
  date: string;
  amount: number;
  /** Charge sits within the tip allowance above the receipt's total; never automatic. */
  tipSuggestion: boolean;
  /** Charge differs from the receipt's amount but is plausibly its adjusted final amount; never automatic. */
  adjusted: boolean;
  card: CardClue;
  store: boolean;
  /** Bank text and receipt both say the phone paid; breaks ties only. */
  walletHint: boolean;
  /** The receipt's card brand is one already learned for this account; breaks ties only. */
  brandHint: boolean;
  /** Amount and date agree plus the store, or for a purchase a card match in its place, and the card does not conflict; a refund always needs the store. */
  eligible: boolean;
}

/** What the card paid, as a magnitude: a refund receipt may print it negative, and the bank side is compared by magnitude too. */
const amountOf = (r: ReceiptRow): number | null => {
  const n = r.card_charge ?? r.total;
  return n === null ? null : Math.abs(n);
};
const isRefundReceipt = (r: ReceiptRow): boolean => r.is_refund === 1 || (r.card_charge ?? r.total ?? 0) < 0;
const isMatchable = (r: ReceiptRow): boolean =>
  r.state === 'open' && (r.read_status === 'read' || r.read_status === 'typed') && amountOf(r) !== null && r.purchase_date !== null;

const bankTexts = (t: TxnRow): string[] => [t.merchant ?? '', t.description, t.bank_description ?? ''];

/** What one pass of decisions shares: the card numbers Ledger knows (waiting receipts have no evidence, so one book serves them all) and the undone pairs. */
export interface MatchContext { book: CardBook; rejected: Set<string> }
const pairKey = (receiptId: number, txnId: number): string => `${receiptId}:${txnId}`;

export function matchContext(sqlite: Database.Database, exceptReceipt: number | null = null): MatchContext {
  const rejected = new Set(
    (sqlite.prepare('SELECT receipt_id, transaction_id FROM receipt_match_rejections').all() as { receipt_id: number; transaction_id: number }[])
      .map((x) => pairKey(x.receipt_id, x.transaction_id)),
  );
  return { book: loadCardBook(sqlite, exceptReceipt), rejected };
}

const TXN_COLUMNS = `
  SELECT t.id, t.account_id, t.date, t.amount, t.description, t.bank_description, m.name AS merchant
  FROM transactions t
  LEFT JOIN merchants m ON m.id = t.merchant_id`;

function windowRows(sqlite: Database.Database, r: ReceiptRow): TxnRow[] {
  const day = dayNumber(r.purchase_date!);
  return sqlite.prepare(`${TXN_COLUMNS}
    WHERE t.date >= ? AND t.date <= ?
      AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.transaction_id = t.id)
  `).all(ymdOf(day - WINDOW_BEFORE_DAYS), ymdOf(day + WINDOW_AFTER_DAYS)) as TxnRow[];
}

/**
 * Charges that fit a receipt. `auto` asks what may attach by itself: exact amounts only, never a
 * pair a person undid. Otherwise differing amounts that plausibly belong are listed too (a tip
 * posted later, a final amount adjusted by a hotel or fuel hold) - suggestions, never automatic.
 */
function candidatesIn(rows: TxnRow[], r: ReceiptRow, ctx: MatchContext, auto: boolean): Candidate[] {
  const amount = amountOf(r);
  if (amount === null || !r.purchase_date) return [];
  const refund = isRefundReceipt(r);
  // A tip line (even one left blank or reading 0.00) means the charge may post above the total, so nothing on such a receipt is automatic.
  const tipLine = r.tip !== null;
  // A tip is added to the receipt's total, which may differ from what the card line says.
  const tipBase = Math.abs(r.total ?? amount);
  // LEDG-69: by itself only on positive evidence of one card payment (a card amount, digits, brand, wallet or a card tender); a slip showing no payment waits for a person's pick.
  const cardPaid = r.tender === 'card' || r.card_charge !== null || !!(r.card_last_four || r.card_brand || r.wallet);
  const notAuto = tipLine || !cardPaid || r.tender === 'cash' || r.tender === 'other' || r.tender === 'split';
  const out: Candidate[] = [];
  for (const t of rows) {
    if (refund ? t.amount >= 0 : t.amount <= 0) continue;
    if (auto && ctx.rejected.has(pairKey(r.id, t.id))) continue;
    // The window applies to every receipt that is weighed against this charge, including a rival.
    const days = dayNumber(t.date) - dayNumber(r.purchase_date!);
    if (days < -WINDOW_BEFORE_DAYS || days > WINDOW_AFTER_DAYS) continue;
    const size = Math.abs(t.amount);
    const exact = Math.abs(size - amount) <= AMOUNT_EPS;
    const texts = bankTexts(t);
    const card = cardClue(ctx.book, r.card_last_four, t.account_id);
    const store = storesAgree(r.store_name, texts);
    // Money in is offered for a refund only at the store that issued it; an unrelated credit is never suggested.
    if (refund && !store) continue;
    const tipSuggestion = !auto && tipLine && !refund && size >= tipBase - AMOUNT_EPS && size <= tipBase * TIP_ALLOWANCE + AMOUNT_EPS;
    // A differing amount is only worth showing when the store or the card also fits.
    const adjusted = !auto && !exact && !tipLine && (store || card === 'match') && Math.abs(size - amount) <= amount * ADJUSTED_ALLOWANCE + AMOUNT_EPS;
    // On a receipt with a tip line the charge may post anywhere from its total up, so only that range is offered, the printed card amount included.
    if (tipLine && !refund ? !tipSuggestion : !exact && !tipSuggestion && !adjusted) continue;
    const walletHint = !!r.wallet && texts.some(hasWalletMark);
    const brandHint = !!r.card_brand && (ctx.book.brands.get(t.account_id)?.has(r.card_brand) ?? false);
    out.push({
      transactionId: t.id, accountId: t.account_id, date: t.date, amount: t.amount, tipSuggestion, adjusted, card, store, walletHint, brandHint,
      // A credit is a refund only at the store that issued it; the same account's unrelated credit is never enough.
      eligible: exact && !notAuto && card !== 'conflict' && (refund ? store : card === 'match' || store),
    });
  }
  return out;
}

// Suggestions follow the same 60-day look-back as matching: an older receipt lists none, though a person can still pick any charge.
const candidatesFor = (sqlite: Database.Database, r: ReceiptRow, ctx: MatchContext, auto: boolean, today: string = localToday()): Candidate[] =>
  r.purchase_date && (auto || dayNumber(today) - dayNumber(r.purchase_date) <= LOOK_FOR_DAYS) ? candidatesIn(windowRows(sqlite, r), r, ctx, auto) : [];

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

const receiptRow = (sqlite: Database.Database, id: number): ReceiptRow | undefined => {
  const r = sqlite.prepare('SELECT * FROM receipts WHERE id = ?').get(id) as ReceiptRow | undefined;
  return r && withoutAiDigits(sqlite, r);
};

/** Everything a person is shown when a receipt waits: every charge that fits, with its clues. */
export function suggestionsFor(sqlite: Database.Database, receiptId: number, opts: { today?: string } = {}): Candidate[] {
  const r = receiptRow(sqlite, receiptId);
  if (!r) return [];
  const suggestionOnly = (c: Candidate): number => Number(c.tipSuggestion || c.adjusted);
  return candidatesFor(sqlite, r, matchContext(sqlite, receiptId), false, opts.today).sort((a, b) =>
    suggestionOnly(a) - suggestionOnly(b) || quality(b) - quality(a) || a.date.localeCompare(b.date) || a.transactionId - b.transactionId);
}

/**
 * Another receipt with the same date, amount and store, and no sign of a different card: probably
 * the same purchase photographed twice. Two receipts whose readable digits differ are different
 * purchases. Never rejected: a person decides. `matchedOnly` finds the twin that already took a
 * charge, which is the one that blocks attaching by itself.
 */
function repeatOf(sqlite: Database.Database, r: ReceiptRow, opts: { matchedOnly: boolean }): number | null {
  const amount = amountOf(r);
  if (amount === null || !r.purchase_date) return null;
  const twins = sqlite.prepare(`
    SELECT o.*, EXISTS (SELECT 1 FROM receipt_matches m WHERE m.receipt_id = o.id) AS is_matched FROM receipts o
    WHERE o.id != ? AND o.purchase_date = ? AND o.state = 'open'
  `).all(r.id, r.purchase_date).map((o) => withoutAiDigits(sqlite, o as ReceiptRow & { is_matched: number })) as (ReceiptRow & { is_matched: number })[];
  const twin = twins.find((o) => (!opts.matchedOnly || o.is_matched === 1) && amountOf(o) === amount && isRefundReceipt(o) === isRefundReceipt(r) && storesAgree(r.store_name, [o.store_name])
    && !(o.card_last_four && r.card_last_four && o.card_last_four !== r.card_last_four));
  return twin?.id ?? null;
}

/** Digits or an amount that only the optional AI model supplied are a hint, never proof that a card paid: attaching by itself needs the built-in reader's or a person's evidence. */
function readAsCardPayment(sqlite: Database.Database, r: ReceiptRow): boolean {
  if (r.tender === 'card' || r.card_brand || r.wallet) return true;
  const ai = new Set((sqlite.prepare("SELECT name FROM receipt_fields WHERE receipt_id = ? AND source = 'ai'").all(r.id) as { name: string }[]).map((f) => f.name));
  return (r.card_charge !== null && !ai.has('cardCharge')) || (!!r.card_last_four && !ai.has('cardLastFour'));
}

/** The charge this receipt would attach to by itself now (null when none, or when anything is as good). */
function autoPick(sqlite: Database.Database, r: ReceiptRow, ctx: MatchContext, oldest: string): Candidate | null {
  if (repeatOf(sqlite, r, { matchedOnly: true }) !== null) return null;
  if (!readAsCardPayment(sqlite, r)) return null;
  const pick = bestOf(candidatesFor(sqlite, r, ctx, true));
  if (!pick) return null;
  // Both ways: the charge must not fit another waiting receipt as well. Receipts past the look-back cannot attach, so they cannot rival.
  const others = sqlite.prepare(`
    SELECT r.* FROM receipts r
    WHERE r.id != ? AND r.state = 'open' AND r.purchase_date >= ?
      AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.receipt_id = r.id)
  `).all(r.id, oldest).map((o) => withoutAiDigits(sqlite, o as ReceiptRow)) as ReceiptRow[];
  if (!others.length) return pick;
  const charge = sqlite.prepare(`${TXN_COLUMNS} WHERE t.id = ?`).get(pick.transactionId) as TxnRow;
  const pickQuality = quality(pick);
  for (const o of others) {
    if (!isMatchable(o)) continue;
    const rival = candidatesIn([charge], o, ctx, true).find((c) => c.eligible);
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

const dollars = (n: number): string => n.toFixed(2);

/** What a person decided about the card, and the digits it was about; a reread that reads the same digits restores it. */
function rememberDecision(sqlite: Database.Database, receiptId: number, how: EvidenceHow, digits: string | null): void {
  const decided = how !== 'auto' && !!digits;
  sqlite.prepare('UPDATE receipt_matches SET card_decision = ?, card_decision_digits = ? WHERE receipt_id = ?')
    .run(decided ? how : null, decided ? digits : null, receiptId);
}

/**
 * Link a receipt to a charge and record what the match taught about the card. A person's pick may
 * differ in amount (the difference is kept with the clues); an automatic match never does. An
 * automatic match asks for a look on the transaction's Review item; when someone else's Review
 * item is already open there it is left alone and the link itself carries the pending look
 * (matched_by 'auto' until "Looks right"), so Undo is always available from the receipt.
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
    const typedDigits = !!sqlite.prepare("SELECT 1 FROM receipt_fields WHERE receipt_id = ? AND name = 'cardLastFour' AND source = 'typed'").get(receiptId);
    const how: EvidenceHow = opts.by === 'auto' ? 'auto' : typedDigits ? 'typed' : 'picked';
    const clues: Record<string, unknown> = {
      amount: amount !== null && Math.abs(Math.abs(t.amount) - amount) <= AMOUNT_EPS ? 'match' : 'differs',
      amountDifference: amount === null ? null : Math.round((Math.abs(t.amount) - amount) * 100) / 100,
      dateDays: r.purchase_date ? dayNumber(t.date) - dayNumber(r.purchase_date) : null,
      card,
      store: storesAgree(r.store_name, chargeTexts(sqlite, txnId)),
    };
    const insert = sqlite.prepare(`
      INSERT INTO receipt_matches (receipt_id, transaction_id, matched_by, confidence, clues_json, before_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insert.run(receiptId, txnId, opts.by, opts.by === 'auto' ? 0.9 : 1, JSON.stringify(clues), JSON.stringify(snapshot(sqlite, txnId)));
    sqlite.prepare("UPDATE receipts SET state = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(receiptId);
    // A person choosing this charge again lifts an earlier Undo of the same pair.
    if (opts.by === 'manual') sqlite.prepare('DELETE FROM receipt_match_rejections WHERE receipt_id = ? AND transaction_id = ?').run(receiptId, txnId);

    const digits = r.card_last_four;
    const recorded = recordEvidence(sqlite, { receiptId, accountId: t.account_id, digits, brand: r.card_brand, how });
    rememberDecision(sqlite, receiptId, how, digits);
    const noted = recorded && card === 'new';
    // A charge that already has a Review row, open or resolved, keeps it untouched: the match is then listed by pendingLooks alone.
    if (opts.by === 'auto' && !sqlite.prepare('SELECT 1 FROM transaction_reviews WHERE transaction_id = ?').get(txnId)) {
      const t2 = sqlite.prepare('SELECT amount FROM transactions WHERE id = ?').get(txnId) as { amount: number };
      const note = `Receipt${r.store_name ? ` from ${r.store_name}` : ''} ($${dollars(Math.abs(t2.amount))}) matched by itself.`;
      flagReview(sqlite, { txnId, reason: 'manual', assigneeId: defaultAssigneeForTxn(sqlite, txnId), note });
      sqlite.prepare('UPDATE receipt_matches SET review_opened = 1 WHERE receipt_id = ?').run(receiptId);
    }
    return { ok: true, noted };
  })();
}

/**
 * Unmatch (also Undo, Change match): the link goes, the trigger forgets what only it taught, and
 * the pair is remembered so no later read, import or sync links it again by itself.
 */
export function unmatchReceipt(sqlite: Database.Database, receiptId: number, opts: { userId?: number | null } = {}): boolean {
  return sqlite.transaction(() => {
    const m = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { transaction_id: number } | undefined;
    if (!m) return false;
    closeReceiptReview(sqlite, receiptId, m.transaction_id, opts.userId ?? null);
    sqlite.prepare('DELETE FROM receipt_matches WHERE receipt_id = ?').run(receiptId);
    sqlite.prepare('INSERT OR IGNORE INTO receipt_match_rejections (receipt_id, transaction_id) VALUES (?, ?)').run(receiptId, m.transaction_id);
    sqlite.prepare('UPDATE receipts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(receiptId);
    return true;
  })();
}

/** Deleting a receipt: its link, the Review item the match opened and what it taught go together (the cascade removes the rest). */
export function releaseReceiptLink(sqlite: Database.Database, receiptId: number, userId: number | null): void {
  const m = sqlite.prepare('SELECT transaction_id FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { transaction_id: number } | undefined;
  if (m) closeReceiptReview(sqlite, receiptId, m.transaction_id, userId);
}

/** A person's "Looks right": the receipt's number is now trusted for this account, and the Review item closes. */
export function confirmReceiptMatch(sqlite: Database.Database, receiptId: number, userId: number | null): boolean {
  return sqlite.transaction(() => {
    const m = sqlite.prepare('SELECT transaction_id, card_account_id, card_not_in_ledger FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as
      { transaction_id: number; card_account_id: number | null; card_not_in_ledger: number } | undefined;
    const r = receiptRow(sqlite, receiptId);
    if (!m || !r) return false;
    const t = sqlite.prepare('SELECT account_id FROM transactions WHERE id = ?').get(m.transaction_id) as { account_id: number };
    // Confirming the charge never undoes a card correction: it confirms the account the person chose, and nothing when they chose none.
    if (m.card_not_in_ledger === 0) {
      recordEvidence(sqlite, { receiptId, accountId: m.card_account_id ?? t.account_id, digits: r.card_last_four, brand: r.card_brand, how: 'confirmed' });
      rememberDecision(sqlite, receiptId, 'confirmed', r.card_last_four);
    }
    closeReceiptReview(sqlite, receiptId, m.transaction_id, userId);
    sqlite.prepare("UPDATE receipt_matches SET matched_by = 'manual' WHERE receipt_id = ? AND matched_by = 'auto'").run(receiptId);
    return true;
  })();
}

/** The account a receipt's printed number belongs to: a person's correction, else the charge's own account. */
const cardAccountSql = `COALESCE(rm.card_account_id, t.account_id)`;

/**
 * "Not this card": the receipt's number does not belong to the account it was linked to. The link
 * to the charge stays and the transaction is untouched. Automatic matching never relearns the
 * number for that account; with `accountId` a person says which account it belongs to instead,
 * and that correction is kept on the link so later saves and rereads do not undo it.
 */
export function rejectCardLink(sqlite: Database.Database, receiptId: number, opts: { accountId: number | null }): boolean {
  return sqlite.transaction(() => {
    const row = sqlite.prepare(`
      SELECT ${cardAccountSql} AS account_id FROM receipt_matches rm JOIN transactions t ON t.id = rm.transaction_id WHERE rm.receipt_id = ?
    `).get(receiptId) as { account_id: number } | undefined;
    const e = sqlite.prepare('SELECT account_id, last_four FROM receipt_card_evidence WHERE receipt_id = ?').get(receiptId) as { account_id: number; last_four: string } | undefined;
    const r = receiptRow(sqlite, receiptId);
    if (!r || !row) return false;
    const digits = e?.last_four ?? r.card_last_four;
    if (!digits || !/^\d{4}$/.test(digits)) return false;
    sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(receiptId);
    sqlite.prepare('INSERT OR IGNORE INTO receipt_card_refusals (account_id, last_four) VALUES (?, ?)').run(e?.account_id ?? row.account_id, digits);
    sqlite.prepare('UPDATE receipt_matches SET card_account_id = ?, card_not_in_ledger = ? WHERE receipt_id = ?').run(opts.accountId, opts.accountId === null ? 1 : 0, receiptId);
    if (opts.accountId !== null) {
      recordEvidence(sqlite, { receiptId, accountId: opts.accountId, digits, brand: r.card_brand, how: 'picked' });
      rememberDecision(sqlite, receiptId, 'picked', digits);
    } else {
      rememberDecision(sqlite, receiptId, 'auto', null);
    }
    return true;
  })();
}

/** The receipt's digits or brand changed (a correction or a reread): what its match taught follows. */
export function refreshEvidence(sqlite: Database.Database, receiptId: number, opts: { typedEdit?: boolean } = {}): void {
  sqlite.transaction(() => {
    const row = sqlite.prepare(`
      SELECT ${cardAccountSql} AS account_id, rm.card_account_id AS explicit, rm.card_not_in_ledger AS none,
             rm.card_decision AS decision, rm.card_decision_digits AS decision_digits, e.how, e.last_four AS seen_digits
      FROM receipt_matches rm
      JOIN transactions t ON t.id = rm.transaction_id
      LEFT JOIN receipt_card_evidence e ON e.receipt_id = rm.receipt_id
      WHERE rm.receipt_id = ?
    `).get(receiptId) as { account_id: number; explicit: number | null; none: number; decision: EvidenceHow | null; decision_digits: string | null; how: EvidenceHow | null; seen_digits: string | null } | undefined;
    const r = receiptRow(sqlite, receiptId);
    if (!row || !r) return;
    // "A card not in Ledger" teaches nothing, however the digits change.
    if (row.none === 1) { sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(receiptId); return; }
    // Strength belongs to the digits it was about: evidence or a pick for other digits is not carried to these.
    // An explicit account choice stays, but a number nobody verified is only learned.
    const digits = r.card_last_four;
    const kept = row.how && row.seen_digits === digits ? row.how : null;
    const decided = row.decision && row.decision_digits === digits ? row.decision : null;
    // Only the event of a person typing the digits is typing; a field that was typed earlier does not turn a later account move or save into one.
    const how = opts.typedEdit ? 'typed' : kept ?? decided ?? null;
    // Nobody picked, confirmed or typed these digits (a reread found new ones, or only the account moved): nothing is learned from them, and what was learned about other digits goes.
    if (!how) { sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(receiptId); return; }
    // Stored strength keeps its evidence valid; only a person typing digits now is a new decision that may lift a refusal another receipt recorded.
    recordEvidence(sqlite, { receiptId, accountId: row.account_id, digits, brand: r.card_brand, how, liftRefusal: !!opts.typedEdit });
  })();
}

/**
 * A linked charge moved to another account: what its receipt taught about the old account goes,
 * and the number is learned again for the new one under the usual rules. A person's own
 * "this number belongs to that account" correction is not touched.
 */
export function chargeAccountChanged(sqlite: Database.Database, txnId: number): void {
  try {
    sqlite.transaction(() => {
      const m = sqlite.prepare('SELECT receipt_id FROM receipt_matches WHERE transaction_id = ? AND card_account_id IS NULL AND card_not_in_ledger = 0').get(txnId) as { receipt_id: number } | undefined;
      if (!m) return;
      sqlite.prepare('DELETE FROM receipt_card_evidence WHERE receipt_id = ?').run(m.receipt_id);
      // A pick or confirmation of the charge was about its old account, so its strength goes with it.
      rememberDecision(sqlite, m.receipt_id, 'auto', null);
      refreshEvidence(sqlite, m.receipt_id);
    })();
  } catch (err) {
    console.error(`[receipts] updating card evidence for transaction ${txnId} failed:`, err instanceof Error ? err.message : err);
  }
}

/**
 * An automatic match owns the Review item it opened until a person touches that item: the Review
 * routes call reviewTakenOver on a flag, reopen, note or assignee change, which ends ownership for
 * good. Another rule re-flagging the row changes its reason, so ownership also needs reason
 * 'manual' with no flagger.
 */
function openedReview(sqlite: Database.Database, receiptId: number, txnId: number): boolean {
  return !!sqlite.prepare(`
    SELECT 1 FROM receipt_matches rm JOIN transaction_reviews r ON r.transaction_id = rm.transaction_id
    WHERE rm.receipt_id = ? AND rm.transaction_id = ? AND rm.review_opened = 1
      AND r.status = 'open' AND r.reason = 'manual' AND r.flagged_by IS NULL
  `).get(receiptId, txnId);
}

export function reviewTakenOver(sqlite: Database.Database, txnId: number): void {
  sqlite.prepare('UPDATE receipt_matches SET review_opened = 0 WHERE transaction_id = ?').run(txnId);
}

function closeReceiptReview(sqlite: Database.Database, receiptId: number, txnId: number, userId: number | null): void {
  if (openedReview(sqlite, receiptId, txnId)) resolveReview(sqlite, { txnId, resolvedBy: userId });
}

/** What this receipt's match taught, read from the evidence that stands now; null once it is withdrawn or was already known. */
export function learnedNote(sqlite: Database.Database, receiptId: number): { lastFour: string; accountId: number; accountName: string } | null {
  const e = sqlite.prepare(`
    SELECT e.last_four, e.account_id, a.name FROM receipt_card_evidence e JOIN accounts a ON a.id = e.account_id WHERE e.receipt_id = ? AND e.how = 'auto'
  `).get(receiptId) as { last_four: string; account_id: number; name: string } | undefined;
  if (!e || cardClue(loadCardBook(sqlite, receiptId), e.last_four, e.account_id) !== 'new') return null;
  return { lastFour: e.last_four, accountId: e.account_id, accountName: e.name };
}

/** Automatic matches still waiting for "Looks right" or Undo, whether or not a Review item of their own exists. */
export function pendingLooks(sqlite: Database.Database): {
  receiptId: number; transactionId: number; storeName: string | null; amount: number; date: string; accountName: string;
  noted: { lastFour: string; accountName: string } | null; reviewOpened: boolean;
}[] {
  const rows = sqlite.prepare(`
    SELECT rm.receipt_id, rm.transaction_id, rm.clues_json, rm.review_opened, r.store_name, t.amount, t.date, a.name AS account_name
    FROM receipt_matches rm
    JOIN receipts r ON r.id = rm.receipt_id
    JOIN transactions t ON t.id = rm.transaction_id
    JOIN accounts a ON a.id = t.account_id
    WHERE rm.matched_by = 'auto'
    ORDER BY t.date DESC, rm.receipt_id DESC
  `).all() as { receipt_id: number; transaction_id: number; clues_json: string | null; review_opened: number; store_name: string | null; amount: number; date: string; account_name: string }[];
  return rows.map((x) => ({
    receiptId: x.receipt_id, transactionId: x.transaction_id, storeName: x.store_name, amount: x.amount, date: x.date, accountName: x.account_name,
    noted: ((l) => (l ? { lastFour: l.lastFour, accountName: l.accountName } : null))(learnedNote(sqlite, x.receipt_id)), reviewOpened: x.review_opened === 1,
  }));
}

// ── The run ────────────────────────────────────────────────────────────────────────────────────

export interface MatchRun { matched: number; checked: number }

/**
 * Attach every waiting receipt that clearly fits one posted charge. Safe to repeat. One receipt is
 * attached at a time and the rest re-judged, because what a match teaches about a card can settle
 * another receipt.
 */
export function runAutomaticAttach(sqlite: Database.Database, opts: { today?: string } = {}): MatchRun {
  const result: MatchRun = { matched: 0, checked: 0 };
  const oldest = ymdOf(dayNumber(opts.today ?? localToday()) - LOOK_FOR_DAYS);
  const tried = new Set<number>();
  for (let again = true; again;) {
    again = false;
    const waiting = (sqlite.prepare(`
      SELECT r.* FROM receipts r
      WHERE r.state = 'open' AND r.purchase_date >= ?
        AND NOT EXISTS (SELECT 1 FROM receipt_matches rm WHERE rm.receipt_id = r.id)
      ORDER BY r.id
    `).all(oldest) as ReceiptRow[]).map((w) => withoutAiDigits(sqlite, w)).filter(isMatchable);
    const ctx = matchContext(sqlite);
    for (const r of waiting) {
      if (tried.has(r.id)) continue;
      result.checked++;
      const pick = autoPick(sqlite, r, ctx, oldest);
      if (!pick) continue;
      const done = attachReceipt(sqlite, r.id, pick.transactionId, { by: 'auto' });
      if (done.ok) { result.matched++; tried.add(r.id); again = true; break; }
    }
  }
  return result;
}

/** Called after reads, imports and syncs: a failure here must never fail the thing that called it. */
/** What the app runs when a charge or a receipt arrives: receipts wait for a person's pick, so nothing attaches (runAutomaticAttach is kept, unused by the app, for a later release). */
export function runReceiptMatching(_sqlite: Database.Database, _opts: { today?: string } = {}): MatchRun {
  return { matched: 0, checked: 0 };
}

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
export function receiptChangedQuietly(sqlite: Database.Database, receiptId: number, opts: { typedEdit?: boolean } = {}): void {
  try {
    refreshEvidence(sqlite, receiptId, opts);
  } catch (err) {
    console.error(`[receipts] updating card evidence for receipt ${receiptId} failed:`, err instanceof Error ? err.message : err);
  }
  matchReceiptsQuietly(sqlite);
}

// ── Where a receipt stands ──────────────────────────────────────────────────────────────────────

export type Stage = 'needs' | 'waiting' | 'matched' | 'aside';
export type StageReason = 'reading' | 'unreadable' | 'pick' | 'paid_cash' | 'not_card' | 'split_tender' | 'possible_duplicate' | 'no_charge_yet' | 'waiting_for_bank' | null;

/**
 * The inbox group a receipt belongs in and why, derived from the receipt and the charges now in
 * Ledger. A list passes the rows and the card numbers it already read so each receipt costs one
 * query for its charges.
 */
export function stageOf(
  sqlite: Database.Database,
  receiptId: number,
  opts: { today?: string; ctx?: MatchContext; row?: ReceiptRow } = {},
): { stage: Stage; reason: StageReason } {
  const today = opts.today ?? localToday();
  const r = opts.row ? withoutAiDigits(sqlite, opts.row) : receiptRow(sqlite, receiptId);
  if (!r) return { stage: 'waiting', reason: null };
  if (sqlite.prepare('SELECT 1 FROM receipt_matches WHERE receipt_id = ?').get(receiptId)) return { stage: 'matched', reason: null };
  if (r.state !== 'open') return { stage: 'aside', reason: null };
  if (r.read_status === 'queued' || r.read_status === 'reading') return { stage: 'waiting', reason: 'reading' };
  // A tender the reader knows explains why a person must pick, with or without a total.
  if (r.tender === 'cash') return { stage: 'needs', reason: 'paid_cash' };
  if (r.tender === 'other') return { stage: 'needs', reason: 'not_card' };
  if (r.tender === 'split') return { stage: 'needs', reason: 'split_tender' };
  if (!isMatchable(r)) return { stage: 'needs', reason: 'unreadable' };
  if (repeatOf(sqlite, r, { matchedOnly: false }) !== null) return { stage: 'needs', reason: 'possible_duplicate' };
  const ctx = opts.ctx ?? matchContext(sqlite, receiptId);
  if (candidatesFor(sqlite, r, ctx, false, today).some((c) => c.card !== 'conflict')) return { stage: 'needs', reason: 'pick' };
  if (dayNumber(today) - dayNumber(r.purchase_date!) >= NO_CHARGE_YET_DAYS) return { stage: 'needs', reason: 'no_charge_yet' };
  return { stage: 'waiting', reason: 'waiting_for_bank' };
}

/** The receipt this one probably duplicates (the same purchase photographed twice), for the screens to flag. */
export const possibleDuplicateOf = (sqlite: Database.Database, receiptId: number): number | null => {
  const r = receiptRow(sqlite, receiptId);
  return r ? repeatOf(sqlite, r, { matchedOnly: false }) : null;
};

/**
 * How the receipt's printed number compares with the account its card belongs to, as it stood
 * before this receipt taught anything. When a person said the card is on no account here,
 * accountId and accountName are null and the clue stays 'new'.
 */
export function linkedCardClue(sqlite: Database.Database, receiptId: number): { clue: CardClue; accountId: number | null; accountName: string | null; how: EvidenceHow | null } | null {
  const row = sqlite.prepare(`
    SELECT ${cardAccountSql} AS account_id, rm.card_not_in_ledger AS none, a.name, e.how,
           CASE WHEN EXISTS (SELECT 1 FROM receipt_fields f WHERE f.receipt_id = r.id AND f.name = 'cardLastFour' AND f.source = 'ai') THEN NULL ELSE r.card_last_four END AS card_last_four
    FROM receipt_matches rm
    JOIN receipts r ON r.id = rm.receipt_id
    JOIN transactions t ON t.id = rm.transaction_id
    JOIN accounts a ON a.id = ${cardAccountSql}
    LEFT JOIN receipt_card_evidence e ON e.receipt_id = rm.receipt_id
    WHERE rm.receipt_id = ?
  `).get(receiptId) as { account_id: number; none: number; name: string; card_last_four: string | null; how: EvidenceHow | null } | undefined;
  if (!row) return null;
  if (row.none === 1) return { clue: 'new', accountId: null, accountName: null, how: null };
  return { clue: cardClue(loadCardBook(sqlite, receiptId), row.card_last_four, row.account_id), accountId: row.account_id, accountName: row.name, how: row.how };
}
