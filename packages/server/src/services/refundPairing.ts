import type Database from 'better-sqlite3';
import { storesAgree } from './storeNames.js';
import { detectTransferSignal, type AccountTokens } from './transferSignal.js';
import { getConfig, setConfig } from './appConfig.js';
import { REVIEW_THRESHOLD } from './categorize.js';
import { flagReview, resolveReview, defaultAssigneeForTxn, isUncategorized } from './reviews.js';

/**
 * Refund pairing: tie a credit to the purchase it refunds.
 *
 * Ledger pairs by itself only when it is certain (one exact same-seller charge on
 * the same account, or a matching Amazon order). Anything less becomes a
 * question with up to three candidates; nothing changes until a person answers.
 * Pairing copies the purchase's category onto the credit and records the earlier
 * one, and never touches either row's date or amount, so each stays in its own
 * month and the totals keep their rule that a refund lowers its category.
 */

export const WINDOW_DAYS = 120;
export const MAX_SUGGESTIONS = 3;
const EPS = 0.005;
export const AUTO_PAIR_KEY = 'refunds.auto_pair';
export const POSSIBLE_REFUND_REASON = 'possible_refund';

/** Words a refund line adds to the seller's name; stripped before comparing names. */
const REFUND_WORDS = /\b(refund(ed)?|return(ed)?|rtrn|rfnd|credit|crd|reversal|reversed|adj(ustment)?|merchandise|purchase|inc)\b/gi;
/** Payment apps name the rail, not the seller: never evidence that two rows are one purchase. */
/** The merchants the Amazon order import matches purchases to (services/amazonMatch.ts). */
const AMAZON_MERCHANTS = new Set(['Amazon', 'Amazon Prime']);
const P2P = /\b(venmo|zelle|cash\s*app|apple\s*cash|paypal)\b/i;

export interface PairRow {
  id: number;
  accountId: number;
  date: string;
  /** Ledger sign: positive = money out, negative = money in. */
  amount: number;
  description: string;
  bankDescription: string | null;
  merchantId: number | null;
  merchant: string | null;
  categoryId: number | null;
  categoryType: string | null;
  legs: { categoryId: number; amount: number }[];
  /** Amazon order number this row belongs to, when the order data knows it. */
  amazonOrder: string | null;
  /** The credit's Amazon refund evidence is contradictory or ambiguous: it may only ask, never pair by itself. */
  orderConflict?: boolean;
}

/** A purchase as the scorer sees it: the row plus what earlier refunds already cover. */
export interface PurchaseRow extends PairRow { refunded: number }

export type Tier = 'excluded' | 'order' | 'auto' | 'suggest' | 'many' | 'none';

export interface Candidate {
  id: number;
  sameSeller: boolean;
  sameAccount: boolean;
  exact: boolean;
  /** Category of the split part whose amount equals the credit, when there is one. */
  legCategory: number | null;
  order: boolean;
  days: number;
  split: boolean;
  categoryId: number | null;
}

export interface Verdict {
  tier: Tier;
  reason: string;
  candidates: Candidate[];
  /** The purchase to pair by itself (auto/order) or the nearest one to ask about. */
  pick: Candidate | null;
}

const day = (s: string): number => Math.floor(Date.parse(`${s}T00:00:00Z`) / 86400000);

/** Refund wording a credit adds to the seller's name; dropped before the shared store comparison. */
const withoutRefundWords = (text: string): string => text.replace(REFUND_WORDS, ' ').replace(/\s+/g, ' ').trim();

/** Whether two statement texts name one seller, by the store comparison the receipt matcher uses. */
export function sellerNamesAgree(a: string, b: string): boolean {
  return storesAgree(withoutRefundWords(a), [withoutRefundWords(b)]);
}

const isRail = (r: PairRow): boolean =>
  (r.merchant != null && P2P.test(r.merchant)) || P2P.test(`${r.description} ${r.bankDescription ?? ''}`);

/**
 * Score one credit against the purchases that could have been refunded. Pure:
 * the caller supplies the rows and the account tokens.
 */
export function scoreRefund(
  credit: PairRow,
  purchases: PurchaseRow[],
  ctx: {
    tokens: AccountTokens;
    accountOf: (id: number) => { classification: string | null; type: string | null };
    /** Purchases this credit was already pulled apart from (declined). */
    declined: Set<number>;
    transferLinked: Set<number>;
    /** Ledger rows matched to the credit's Amazon order, in or out of the window; more than one means shipments. */
    orderRows?: number;
  },
): Verdict {
  const none = (tier: Tier, reason: string, candidates: Candidate[] = []): Verdict => ({ tier, reason, candidates, pick: null });

  if (credit.categoryType === 'transfer' || credit.categoryType === 'income' || ctx.transferLinked.has(credit.id)) {
    return none('excluded', 'filed or linked as a transfer or income');
  }
  const acct = ctx.accountOf(credit.accountId);
  const signal = detectTransferSignal({
    description: credit.description, bankDescription: credit.bankDescription, amount: credit.amount,
    accountClassification: acct.classification, accountType: acct.type,
  }, ctx.tokens);
  if (signal.strength === 'strong') return none('excluded', `reads as a ${signal.kind}`);
  if (isRail(credit)) return none('excluded', 'payment app: names the rail, not a seller');

  const size = Math.abs(credit.amount);
  const sellerText = credit.description;
  const cands: Candidate[] = [];
  for (const p of purchases) {
    if (p.id === credit.id || !(p.amount > 0) || p.categoryType === 'transfer' || p.categoryType === 'income'
      || ctx.transferLinked.has(p.id) || isRail(p) || ctx.declined.has(p.id)) continue;
    const days = day(credit.date) - day(p.date);
    if (days < 0 || days > WINDOW_DAYS) continue;
    if (size > p.amount - p.refunded + EPS) continue;
    const order = !!credit.amazonOrder && p.amazonOrder === credit.amazonOrder;
    const sameSeller = order || (credit.merchantId != null && credit.merchantId === p.merchantId)
      || [p.merchant, p.description, p.bankDescription].some((t) => t != null && sellerNamesAgree(sellerText, t));
    if (!sameSeller) continue;
    const leg = p.legs.find((l) => Math.abs(l.amount - size) <= EPS);
    cands.push({
      id: p.id, sameSeller, order, days,
      sameAccount: p.accountId === credit.accountId,
      exact: p.refunded === 0 && Math.abs(p.amount - size) <= EPS,
      legCategory: leg ? leg.categoryId : null,
      split: p.legs.length > 0,
      categoryId: p.categoryId,
    });
  }
  // Display order is the nearest purchase first; what makes a pairing safe is decided below, not by this order.
  cands.sort((x, y) => x.days - y.days || y.id - x.id);

  if (credit.amazonOrder && !credit.orderConflict) {
    const byOrder = cands.filter((c) => c.order);
    // One purchase carries the order anywhere in the ledger, it fits, and it is on the credit's own
    // account: anything else (several shipments, another card) is a question.
    if (byOrder.length === 1 && byOrder[0].sameAccount && (ctx.orderRows ?? 1) === 1) {
      return { tier: 'order', reason: 'Amazon order number on both charges', candidates: cands, pick: byOrder[0] };
    }
    if (byOrder.length > 0) return { tier: 'suggest', reason: 'the Amazon order has more than one possible charge', candidates: byOrder, pick: byOrder[0] };
  }
  // A credit that knows its Amazon order but found no purchase for it, or whose Amazon refund evidence
  // conflicts, never pairs by itself.
  const askOnly = !!credit.amazonOrder || !!credit.orderConflict;

  // Suggestions: same-account charges that fit, and whole-amount charges on another account (a partial
  // amount elsewhere is a guess), nearest first. Every ordinary tier offers only these.
  const pool = cands.filter((c) => c.sameAccount || c.exact);
  const exactSame = cands.filter((c) => c.exact && c.sameAccount);
  if (exactSame.length === 1) {
    // A larger charge from the same seller could hold this as a partial refund:
    // automatic only when that reading would file it the same way.
    const only = exactSame[0];
    const rivals = cands.filter((c) => c.sameAccount && !c.exact);
    const sameFiling = rivals.every((c) => !c.split && !only.split && c.categoryId === only.categoryId);
    if (sameFiling && !askOnly) {
      return { tier: 'auto', reason: rivals.length ? 'only same-amount charge; larger ones share its category' : 'only same-seller, same-account, same-amount charge', candidates: pool, pick: only };
    }
    return { tier: 'suggest', reason: 'one same-amount charge, but larger ones in other categories could hold it', candidates: pool, pick: only };
  }
  if (exactSame.length > 1) return { tier: 'suggest', reason: `${exactSame.length} equal charges`, candidates: pool, pick: exactSame[0] };

  if (pool.length >= 1 && pool.length <= MAX_SUGGESTIONS) return { tier: 'suggest', reason: `${pool.length} same-seller ${pool.length === 1 ? 'charge' : 'charges'}`, candidates: pool, pick: pool[0] };
  if (pool.length > MAX_SUGGESTIONS) return { tier: 'many', reason: `${pool.length} same-seller charges could hold it`, candidates: pool, pick: pool[0] };
  return none('none', 'no charge from this seller fits');
}

// ───────────────────────── database side ─────────────────────────

interface RawRow {
  id: number; account_id: number; date: string; amount: number; description: string; bank_description: string | null;
  merchant_id: number | null; merchant: string | null; category_id: number | null; ctype: string | null;
}

const SELECT_ROW = `
  SELECT t.id, t.account_id, t.date, t.amount, t.description, t.bank_description, t.merchant_id,
         m.name AS merchant, t.category_id, c.type AS ctype
  FROM transactions t
  LEFT JOIN merchants m ON m.id = t.merchant_id
  LEFT JOIN categories c ON c.id = t.category_id`;

function hydrate(sqlite: Database.Database, raws: RawRow[], orderOf: (r: RawRow) => string | null): PairRow[] {
  if (raws.length === 0) return [];
  const ids = raws.map((r) => r.id);
  const legs = new Map<number, { categoryId: number; amount: number }[]>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = sqlite.prepare(
      `SELECT transaction_id, category_id, amount FROM transaction_splits WHERE transaction_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`,
    ).all(...chunk) as { transaction_id: number; category_id: number; amount: number }[];
    for (const l of rows) (legs.get(l.transaction_id) ?? legs.set(l.transaction_id, []).get(l.transaction_id)!).push({ categoryId: l.category_id, amount: l.amount });
  }
  return raws.map((r) => ({
    id: r.id, accountId: r.account_id, date: r.date, amount: r.amount, description: r.description,
    bankDescription: r.bank_description, merchantId: r.merchant_id, merchant: r.merchant,
    categoryId: r.category_id, categoryType: r.ctype, legs: legs.get(r.id) ?? [], amazonOrder: orderOf(r),
  }));
}

/** Order numbers of the given purchase rows, from their order matches. */
function purchaseOrderMap(sqlite: Database.Database, ids: number[]): Map<number, string> {
  const map = new Map<number, string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = sqlite.prepare(`SELECT transaction_id, order_number FROM amazon_matches WHERE transaction_id IN (${chunk.map(() => '?').join(',')})`)
      .all(...chunk) as { transaction_id: number; order_number: string }[];
    for (const r of rows) map.set(r.transaction_id, r.order_number);
  }
  return map;
}

/**
 * Order number of an Amazon refund credit. It needs a credit from Amazon, exactly one
 * refund charge of the same size posted within a few days, no other Amazon credit of that
 * size and date that the same charge could belong to, and a card that does not contradict
 * the charge's recorded payment method. No refund charge at all says nothing; a charge that is
 * contradicted or shared is a conflict, which may still ask but never pairs by itself.
 */
function refundOrder(sqlite: Database.Database, credit: { id: number; date: string; amount: number; merchant: string | null; accountLastFour: string | null }): { order: string | null; conflict: boolean } {
  const noEvidence = { order: null, conflict: false };
  const conflict = { order: null, conflict: true };
  if (!credit.merchant || !AMAZON_MERCHANTS.has(credit.merchant)) return noEvidence;
  const size = Math.abs(credit.amount);
  // Credit posts from 3 days before to 4 days after the refund charge; the rival check below uses the same relation.
  const charges = sqlite.prepare(`
    SELECT id, order_number, charge_date, payment_method FROM amazon_charges
    WHERE is_refund = 1 AND order_number IS NOT NULL AND ABS(ABS(amount) - ?) < 0.005
      AND julianday(?) - julianday(charge_date) BETWEEN -3 AND 4
  `).all(size, credit.date) as { id: number; order_number: string; charge_date: string; payment_method: string | null }[];
  if (charges.length === 0) return noEvidence;
  if (charges.length !== 1) return conflict;
  const charge = charges[0];
  const last4 = charge.payment_method?.match(/(\d{4})\D*$/)?.[1];
  if (last4 && credit.accountLastFour && last4 !== credit.accountLastFour) return conflict;
  // Another Amazon credit that this charge could equally belong to makes the claim ambiguous.
  const rivals = sqlite.prepare(`
    SELECT COUNT(*) AS n FROM transactions t JOIN merchants m ON m.id = t.merchant_id
    WHERE t.amount < 0 AND ABS(ABS(t.amount) - ?) < 0.005 AND m.name IN ('Amazon', 'Amazon Prime')
      AND julianday(t.date) - julianday(?) BETWEEN -3 AND 4
  `).get(size, charge.charge_date) as { n: number };
  return rivals.n === 1 ? { order: charge.order_number, conflict: false } : conflict;
}

const lastFourOf = (sqlite: Database.Database, accountId: number): string | null =>
  (sqlite.prepare('SELECT last_four FROM accounts WHERE id = ?').get(accountId) as { last_four: string | null } | undefined)?.last_four ?? null;

function accountTokens(sqlite: Database.Database): { tokens: AccountTokens; accountOf: (id: number) => { classification: string | null; type: string | null } } {
  const rows = sqlite.prepare('SELECT id, name, last_four, classification, type FROM accounts').all() as
    { id: number; name: string | null; last_four: string | null; classification: string | null; type: string | null }[];
  const tokens: AccountTokens = { all: [], cards: [], names: [] };
  const byId = new Map<number, { classification: string | null; type: string | null }>();
  for (const a of rows) {
    byId.set(a.id, { classification: a.classification, type: a.type });
    const name = (a.name ?? '').trim().toLowerCase();
    if (name && !tokens.names.includes(name)) tokens.names.push(name);
    if (!a.last_four || !/^\d{4}$/.test(a.last_four)) continue;
    tokens.all.push(a.last_four);
    if (a.classification === 'liability' && a.type === 'credit') tokens.cards.push(a.last_four);
  }
  return { tokens, accountOf: (id) => byId.get(id) ?? { classification: null, type: null } };
}

export function autoPairEnabled(sqlite: Database.Database): boolean {
  return getConfig(sqlite, AUTO_PAIR_KEY) !== '0';
}
export function setAutoPair(sqlite: Database.Database, on: boolean): void {
  setConfig(sqlite, AUTO_PAIR_KEY, on ? '1' : '0');
}

/** A credit Ledger may consider: money in, filed as spending or not filed, no transfer link. */
function loadCredit(sqlite: Database.Database, id: number): RawRow | null {
  const row = sqlite.prepare(`${SELECT_ROW} WHERE t.id = ? AND t.amount < 0`).get(id) as RawRow | undefined;
  return row ?? null;
}

const inList = (n: number): string => Array(n).fill('?').join(',');

/** Which of `ids` are one side of a linked transfer. */
function transferLinkedAmong(sqlite: Database.Database, ids: number[]): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = sqlite.prepare(
      `SELECT from_transaction_id f, to_transaction_id t FROM transfer_links WHERE status = 'linked' AND (from_transaction_id IN (${inList(chunk.length)}) OR to_transaction_id IN (${inList(chunk.length)}))`,
    ).all(...chunk, ...chunk) as { f: number; t: number }[];
    for (const l of rows) { out.add(l.f); out.add(l.t); }
  }
  return out;
}

/** What linked refunds already cover on each of `ids`. */
function refundedAmong(sqlite: Database.Database, ids: number[], exceptCredit: number | null = null): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = sqlite.prepare(
      `SELECT purchase_transaction_id p, SUM(amount) s FROM refund_links WHERE status = 'linked' AND refund_transaction_id != ? AND purchase_transaction_id IN (${inList(chunk.length)}) GROUP BY p`,
    ).all(exceptCredit ?? -1, ...chunk) as { p: number; s: number }[];
    for (const r of rows) out.set(r.p, r.s);
  }
  return out;
}

/** Purchases within reach of a credit, with what earlier refunds already cover. */
function loadPurchases(sqlite: Database.Database, credit: RawRow): PurchaseRow[] {
  const from = new Date(day(credit.date) * 86400000 - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const raws = sqlite.prepare(`${SELECT_ROW} WHERE t.amount > 0 AND t.date >= ? AND t.date <= ? AND t.id != ?`).all(from, credit.date, credit.id) as RawRow[];
  const orders = purchaseOrderMap(sqlite, raws.map((r) => r.id));
  const rows = hydrate(sqlite, raws, (r) => orders.get(r.id) ?? null);
  const refunded = refundedAmong(sqlite, rows.map((r) => r.id), credit.id);
  return rows.map((r) => ({ ...r, refunded: refunded.get(r.id) ?? 0 }));
}

export interface RefundCandidate {
  id: number; date: string; description: string; amount: number; accountId: number;
  merchantName: string | null; accountName: string; sameAccount: boolean; days: number;
  /** Category the credit would take if paired with this purchase, or null when it keeps its own. */
  categoryId: number | null;
}

export interface Assessment {
  tier: Tier;
  reason: string;
  candidates: Candidate[];
  pick: Candidate | null;
}

export function assessCredit(sqlite: Database.Database, creditId: number): Assessment | null {
  const raw = loadCredit(sqlite, creditId);
  if (!raw) return null;
  const evidence = refundOrder(sqlite, { id: raw.id, date: raw.date, amount: raw.amount, merchant: raw.merchant, accountLastFour: lastFourOf(sqlite, raw.account_id) });
  const [hydrated] = hydrate(sqlite, [raw], () => evidence.order);
  const credit: PairRow = { ...hydrated, orderConflict: evidence.conflict };
  const declined = new Set(
    (sqlite.prepare("SELECT purchase_transaction_id p FROM refund_links WHERE status = 'declined' AND refund_transaction_id = ? AND purchase_transaction_id IS NOT NULL").all(creditId) as { p: number }[]).map((r) => r.p),
  );
  const purchases = loadPurchases(sqlite, raw);
  const transferLinked = transferLinkedAmong(sqlite, [creditId, ...purchases.map((p) => p.id)]);
  const orderRows = credit.amazonOrder
    ? (sqlite.prepare('SELECT COUNT(*) AS n FROM amazon_matches WHERE order_number = ?').get(credit.amazonOrder) as { n: number }).n
    : undefined;
  return scoreRefund(credit, purchases, { ...accountTokens(sqlite), declined, transferLinked, orderRows });
}

/**
 * The category a credit takes from `purchaseId` for `amount`, or null to leave it as it is:
 * the purchase's own category, or for a split purchase the one part equal to the credit. It is
 * null when more than one equal part files differently, when the category is not an expense
 * category, and when the credit is already split (it keeps its own parts).
 */
export function categoryToCopy(sqlite: Database.Database, purchaseId: number, amount: number, creditId: number | null = null): number | null {
  if (creditId != null && sqlite.prepare('SELECT 1 FROM transaction_splits WHERE transaction_id = ?').get(creditId)) return null;
  const legs = sqlite.prepare(`
    SELECT s.category_id AS id, c.type AS type FROM transaction_splits s JOIN categories c ON c.id = s.category_id
    WHERE s.transaction_id = ? AND ABS(s.amount - ?) <= ${EPS}
  `).all(purchaseId, Math.abs(amount)) as { id: number; type: string }[];
  const hasLegs = !!sqlite.prepare('SELECT 1 FROM transaction_splits WHERE transaction_id = ?').get(purchaseId);
  if (hasLegs) {
    const kinds = new Set(legs.map((l) => l.id));
    const only = legs[0];
    return kinds.size === 1 && only.type === 'expense' ? only.id : null;
  }
  const row = sqlite.prepare('SELECT c.id AS id, c.type AS type FROM transactions t JOIN categories c ON c.id = t.category_id WHERE t.id = ?').get(purchaseId) as { id: number; type: string } | undefined;
  return row && row.type === 'expense' ? row.id : null;
}

export type LinkError = 'not-a-credit' | 'not-a-purchase' | 'too-large' | 'before-purchase' | 'transfer' | 'not-found';

const categoryTypeOf = (sqlite: Database.Database, id: number): string | null =>
  (sqlite.prepare('SELECT c.type AS t FROM transactions x LEFT JOIN categories c ON c.id = x.category_id WHERE x.id = ?').get(id) as { t: string | null } | undefined)?.t ?? null;

/**
 * Close the "Possible refund" question about a credit once a person has answered it
 * (a pair or "None of these"). It is the one place that may close it: category edits,
 * Mark reviewed and Apply to existing leave it open. A credit still without a category
 * returns to Review for that reason; a categorized one whose only open item was the
 * uncategorized flag no longer needs it.
 */
function closeRefundQuestion(sqlite: Database.Database, creditId: number, userId: number | null, copied = false, owedBefore?: boolean): void {
  const open = sqlite.prepare("SELECT reason FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(creditId) as { reason: string } | undefined;
  const owed = owedBefore ?? owesCategoryReview(sqlite, creditId);
  if (open?.reason === POSSIBLE_REFUND_REASON) resolveReview(sqlite, { txnId: creditId, resolvedBy: userId, answered: true });
  // The question replaced any low-confidence category review. Answering it must give that review back,
  // unless the category it was about is gone (copied from the purchase).
  if (owed && !copied) flagReview(sqlite, { txnId: creditId, reason: 'auto_low_confidence', assigneeId: defaultAssigneeForTxn(sqlite, creditId) });
  else if (owed && open?.reason === 'auto_low_confidence') resolveReview(sqlite, { txnId: creditId, resolvedBy: userId });
  if (isUncategorized(sqlite, creditId)) {
    flagReview(sqlite, { txnId: creditId, reason: 'auto_uncategorized', assigneeId: defaultAssigneeForTxn(sqlite, creditId) });
  } else if (open?.reason === 'auto_uncategorized') {
    resolveReview(sqlite, { txnId: creditId, resolvedBy: userId });
  }
}

/**
 * Does the credit's own category still await a person's review? True only while a review is open for it
 * (the low-confidence one, or the refund question that replaced it) and its score is below the bar, so a
 * category someone marked reviewed is never reopened.
 */
function owesCategoryReview(sqlite: Database.Database, creditId: number): boolean {
  const row = sqlite.prepare(`
    SELECT t.categorize_confidence AS conf, r.reason FROM transactions t
    JOIN categories c ON c.id = t.category_id
    JOIN transaction_reviews r ON r.transaction_id = t.id AND r.status = 'open'
    WHERE t.id = ? AND c.type != 'transfer' AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)
  `).get(creditId) as { conf: number | null; reason: string } | undefined;
  return !!row && row.conf != null && row.conf < REVIEW_THRESHOLD && (row.reason === 'auto_low_confidence' || row.reason === POSSIBLE_REFUND_REASON);
}

/**
 * Pair a credit with a purchase. Both rows keep their date and amount. The credit
 * takes the purchase's category (or an equal split part's), remembering its own and
 * the one it took; a credit that already has splits keeps them. The question about
 * the credit, if open, is answered.
 */
export function linkRefund(
  sqlite: Database.Database,
  opts: { creditId: number; purchaseId: number; by: 'auto' | 'manual'; userId?: number | null },
): { ok: true; categoryId: number | null; copied: boolean } | { ok: false; error: LinkError } {
  const { creditId, purchaseId, by, userId = null } = opts;
  const credit = sqlite.prepare('SELECT id, amount, date FROM transactions WHERE id = ?').get(creditId) as { id: number; amount: number; date: string } | undefined;
  const purchase = sqlite.prepare('SELECT id, amount, date FROM transactions WHERE id = ?').get(purchaseId) as { id: number; amount: number; date: string } | undefined;
  if (!credit || !purchase) return { ok: false, error: 'not-found' };
  if (!(credit.amount < 0)) return { ok: false, error: 'not-a-credit' };
  if (!(purchase.amount > 0)) return { ok: false, error: 'not-a-purchase' };
  const purchaseType = categoryTypeOf(sqlite, purchaseId);
  if (purchaseType === 'transfer' || purchaseType === 'income') return { ok: false, error: 'not-a-purchase' };
  if (categoryTypeOf(sqlite, creditId) === 'transfer' || transferLinkedAmong(sqlite, [creditId, purchaseId]).size > 0) return { ok: false, error: 'transfer' };
  if (purchase.date > credit.date) return { ok: false, error: 'before-purchase' };
  const size = Math.abs(credit.amount);

  return sqlite.transaction(() => {
    const covered = refundedAmong(sqlite, [purchaseId], creditId).get(purchaseId) ?? 0;
    if (size > purchase.amount - covered + EPS) return { ok: false as const, error: 'too-large' as const };
    // Re-pairing frees the credit's current purchase first, so the category it
    // had before that pair is what this one remembers.
    unlinkRefund(sqlite, { creditId, decline: false });
    const own = sqlite.prepare('SELECT category_id, categorize_confidence AS conf FROM transactions WHERE id = ?').get(creditId) as { category_id: number | null; conf: number | null };
    const owed = owesCategoryReview(sqlite, creditId);
    const copy = categoryToCopy(sqlite, purchaseId, credit.amount, creditId);
    const copied = copy != null && copy !== own.category_id;
    sqlite.prepare(`
      INSERT INTO refund_links (purchase_transaction_id, refund_transaction_id, amount, linked_by, status, category_before, category_copied, confidence_before, review_before)
      VALUES (?, ?, ?, ?, 'linked', ?, ?, ?, ?)
      ON CONFLICT(purchase_transaction_id, refund_transaction_id) WHERE purchase_transaction_id IS NOT NULL DO UPDATE SET
        status = 'linked', linked_by = excluded.linked_by, amount = excluded.amount,
        category_before = excluded.category_before, category_copied = excluded.category_copied,
        confidence_before = excluded.confidence_before, review_before = excluded.review_before, unlinked_at = NULL
    `).run(purchaseId, creditId, size, by, own.category_id, copied ? copy : null, copied ? own.conf : null, copied && owed ? 1 : 0);
    // A "none of these" no longer applies once the credit is paired.
    sqlite.prepare('DELETE FROM refund_links WHERE refund_transaction_id = ? AND purchase_transaction_id IS NULL').run(creditId);
    // The old category's confidence does not describe the copied one.
    if (copied) sqlite.prepare('UPDATE transactions SET category_id = ?, categorize_confidence = NULL WHERE id = ?').run(copy, creditId);
    closeRefundQuestion(sqlite, creditId, userId, copied, owed);
    return { ok: true as const, categoryId: copied ? copy : own.category_id, copied };
  })();
}

/**
 * A person refiled these credits: the category a pair copied is now theirs, so Unlink must never
 * restore over it, even if they later pick the copied category again. Call in the edit's transaction.
 */
export function forgetCopiedCategory(sqlite: Database.Database, creditIds: number[]): void {
  // Chunked like reconcileRefundLinks: one statement with every id would pass SQLite's bind limit on a large Apply to existing.
  for (let i = 0; i < creditIds.length; i += RECONCILE_CHUNK) {
    const chunk = creditIds.slice(i, i + RECONCILE_CHUNK);
    sqlite.prepare(`UPDATE refund_links SET category_copied = NULL, review_before = NULL WHERE status = 'linked' AND category_copied IS NOT NULL AND refund_transaction_id IN (${inList(chunk.length)})`).run(...chunk);
  }
}

/**
 * Take a credit back out of its pair. Restores the category pairing replaced
 * (only while the credit still has the one pairing gave it) and, unless `decline`
 * is false, records the pair as declined so Ledger never suggests that purchase
 * for this credit again.
 */
export function unlinkRefund(sqlite: Database.Database, opts: { creditId: number; decline?: boolean }): { purchaseId: number; categoryId: number | null; restored: boolean } | null {
  const link = sqlite.prepare("SELECT id, purchase_transaction_id AS purchaseId, category_before AS before, category_copied AS copied, confidence_before AS conf, review_before AS owed FROM refund_links WHERE status = 'linked' AND refund_transaction_id = ?")
    .get(opts.creditId) as { id: number; purchaseId: number; before: number | null; copied: number | null; conf: number | null; owed: number | null } | undefined;
  if (!link) return null;
  return sqlite.transaction(() => {
    if (opts.decline === false) sqlite.prepare('DELETE FROM refund_links WHERE id = ?').run(link.id);
    else sqlite.prepare("UPDATE refund_links SET status = 'declined', unlinked_at = datetime('now') WHERE id = ?").run(link.id);
    const now = (sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(opts.creditId) as { category_id: number | null } | undefined)?.category_id ?? null;
    // The stored copy, not the purchase's category today: the purchase may have been refiled since.
    const restored = link.copied != null && now === link.copied;
    if (restored) {
      sqlite.prepare('UPDATE transactions SET category_id = ?, categorize_confidence = ? WHERE id = ?').run(link.before, link.conf, opts.creditId);
      // Give back the review the earlier category still owed; a category someone confirmed stays confirmed.
      if (link.owed === 1 && link.before != null && categoryTypeOf(sqlite, opts.creditId) !== 'transfer') {
        flagReview(sqlite, { txnId: opts.creditId, reason: 'auto_low_confidence', assigneeId: defaultAssigneeForTxn(sqlite, opts.creditId) });
      }
    }
    if (isUncategorized(sqlite, opts.creditId)) {
      flagReview(sqlite, { txnId: opts.creditId, reason: 'auto_uncategorized', assigneeId: defaultAssigneeForTxn(sqlite, opts.creditId) });
    }
    return { purchaseId: link.purchaseId, categoryId: restored ? link.before : now, restored };
  })();
}

const RECONCILE_CHUNK = 5000;

/**
 * Keep stored pairs and open questions true after a write to a purchase, a credit or a
 * transfer link. Every credit on a touched purchase is checked together. A pair is unlinked
 * (the credit's category restored, no decline recorded) when its credit stopped being money
 * in, its purchase stopped being money out, the dates now run backwards, either row joined a
 * transfer or took a transfer or income category, or its refunds together exceed the
 * purchase (newest first). A credit whose amount changed restates its covered amount. An open
 * "Possible refund" question on a row that can no longer be a refund is closed. With no `ids`,
 * everything is checked. Runs inside the caller's transaction when there is one; returns the
 * months of the credits it unlinked, so the caller can re-check budgets once the write commits.
 */
export function reconcileRefundLinks(sqlite: Database.Database, ids?: number[]): string[] {
  if (ids && ids.length === 0) return [];
  // The touched-purchase query binds each id three times; stay under SQLite's variable limit.
  if (ids && ids.length > RECONCILE_CHUNK) {
    return sqlite.transaction(() => {
      const months: string[] = [];
      for (let i = 0; i < ids.length; i += RECONCILE_CHUNK) months.push(...reconcileRefundLinks(sqlite, ids.slice(i, i + RECONCILE_CHUNK)));
      return months;
    })();
  }
  const marks = ids ? inList(ids.length) : '';
  const touched = ids
    ? `AND (rl.refund_transaction_id IN (${marks}) OR rl.purchase_transaction_id IN (
         SELECT purchase_transaction_id FROM refund_links WHERE status = 'linked' AND (refund_transaction_id IN (${marks}) OR purchase_transaction_id IN (${marks}))))`
    : '';
  const args = ids ? [...ids, ...ids, ...ids] : [];
  return sqlite.transaction(() => {
    const links = sqlite.prepare(`
      SELECT rl.id, rl.refund_transaction_id AS creditId, rl.purchase_transaction_id AS purchaseId, rl.amount,
             r.amount AS rAmount, r.date AS rDate, p.amount AS pAmount, p.date AS pDate,
             rc.type AS rType, pc.type AS pType
      FROM refund_links rl
      JOIN transactions r ON r.id = rl.refund_transaction_id
      JOIN transactions p ON p.id = rl.purchase_transaction_id
      LEFT JOIN categories rc ON rc.id = r.category_id
      LEFT JOIN categories pc ON pc.id = p.category_id
      WHERE rl.status = 'linked' ${touched} ORDER BY rl.id
    `).all(...args) as { id: number; creditId: number; purchaseId: number; amount: number; rAmount: number; rDate: string; pAmount: number; pDate: string; rType: string | null; pType: string | null }[];
    const months: string[] = [];
    const transfers = transferLinkedAmong(sqlite, links.flatMap((l) => [l.creditId, l.purchaseId]));
    const drop = (l: { creditId: number; rDate: string }) => {
      unlinkRefund(sqlite, { creditId: l.creditId, decline: false });
      months.push(l.rDate.slice(0, 7));
    };
    const keep: typeof links = [];
    for (const l of links) {
      const broken = !(l.rAmount < 0) || !(l.pAmount > 0) || l.pDate > l.rDate
        || transfers.has(l.creditId) || transfers.has(l.purchaseId)
        || l.rType === 'transfer' || l.pType === 'transfer' || l.pType === 'income';
      if (broken) drop(l); else keep.push(l);
    }
    const used = new Map<number, number>();
    for (const l of keep) {
      const size = Math.abs(l.rAmount);
      const total = (used.get(l.purchaseId) ?? 0) + size;
      if (total > l.pAmount + EPS) { drop(l); continue; }
      used.set(l.purchaseId, total);
      if (Math.abs(l.amount - size) > EPS) sqlite.prepare('UPDATE refund_links SET amount = ? WHERE id = ?').run(size, l.id);
    }
    closeInvalidQuestions(sqlite, ids);
    return months;
  })();
}

/** A credit that can no longer be asked about: not a credit, filed as a transfer, or one side of a transfer link. */
const NOT_A_REFUND_CREDIT = `(t.amount >= 0 OR c.type = 'transfer'
  OR EXISTS (SELECT 1 FROM transfer_links tl WHERE tl.status = 'linked' AND (tl.from_transaction_id = t.id OR tl.to_transaction_id = t.id)))`;

/** Close open "Possible refund" questions on rows that stopped being credits that could be refunds. */
function closeInvalidQuestions(sqlite: Database.Database, ids?: number[]): void {
  const rows = sqlite.prepare(`
    SELECT t.id FROM transaction_reviews q JOIN transactions t ON t.id = q.transaction_id
    LEFT JOIN categories c ON c.id = t.category_id
    WHERE q.status = 'open' AND q.reason = '${POSSIBLE_REFUND_REASON}'
      ${ids ? `AND t.id IN (${inList(ids.length)})` : ''}
      AND ${NOT_A_REFUND_CREDIT}
  `).all(...(ids ?? [])) as { id: number }[];
  for (const r of rows) closeRefundQuestion(sqlite, r.id, null);
}

/** True when this row cannot be asked about as it stands; a later correction can make it eligible again. */
export function refundQuestionInvalid(sqlite: Database.Database, id: number): boolean {
  return !!sqlite.prepare(`
    SELECT 1 FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ? AND ${NOT_A_REFUND_CREDIT}
  `).get(id);
}

/**
 * Before purchases are deleted: free the surviving credits paired with them, so each
 * gets its earlier category back instead of keeping a copy no pair explains. Returns the
 * months of the credits it freed.
 */
export function releaseRefundsOfPurchases(sqlite: Database.Database, purchaseIds: number[], alsoDeleting: number[] = []): string[] {
  if (purchaseIds.length === 0) return [];
  const going = new Set(alsoDeleting);
  const credits = sqlite.prepare(
    `SELECT rl.refund_transaction_id AS id, t.date FROM refund_links rl JOIN transactions t ON t.id = rl.refund_transaction_id
     WHERE rl.status = 'linked' AND rl.purchase_transaction_id IN (${inList(purchaseIds.length)})`,
  ).all(...purchaseIds) as { id: number; date: string }[];
  const months: string[] = [];
  for (const c of credits) {
    if (going.has(c.id)) continue;
    unlinkRefund(sqlite, { creditId: c.id, decline: false });
    months.push(c.date.slice(0, 7));
  }
  return months;
}

/** "None of these": record that no purchase fits so Ledger stops asking about this credit. */
export function dismissCredit(sqlite: Database.Database, creditId: number, userId: number | null): void {
  const credit = sqlite.prepare('SELECT amount FROM transactions WHERE id = ?').get(creditId) as { amount: number } | undefined;
  if (!credit) return;
  sqlite.transaction(() => {
    sqlite.prepare(`
      INSERT INTO refund_links (purchase_transaction_id, refund_transaction_id, amount, linked_by, status)
      VALUES (NULL, ?, ?, 'manual', 'declined')
      ON CONFLICT(refund_transaction_id) WHERE purchase_transaction_id IS NULL DO NOTHING
    `).run(creditId, Math.abs(credit.amount));
    closeRefundQuestion(sqlite, creditId, userId);
  })();
}

/** Does this credit have a standing answer (paired, or "none of these")? */
export const answered = (sqlite: Database.Database, creditId: number): boolean => !!sqlite.prepare(
  "SELECT 1 FROM refund_links WHERE refund_transaction_id = ? AND ((status = 'linked') OR purchase_transaction_id IS NULL)",
).get(creditId);

export interface PairSummary { paired: number; asked: number }

/**
 * Pair or ask about the given credits (new rows from a sync, import or manual add).
 * Idempotent: a credit that is paired, dismissed or already asked about is left alone.
 * With automatic pairing off, the sure cases become questions too.
 */
export function pairNewCredits(sqlite: Database.Database, creditIds: number[]): PairSummary {
  const summary: PairSummary = { paired: 0, asked: 0 };
  for (const id of creditIds) {
    try {
      const auto = autoPairEnabled(sqlite);
      if (answered(sqlite, id)) continue;
      const v = assessCredit(sqlite, id);
      if (!v) continue;
      if ((v.tier === 'auto' || v.tier === 'order') && v.pick && auto) {
        if (linkRefund(sqlite, { creditId: id, purchaseId: v.pick.id, by: 'auto' }).ok) summary.paired++;
      } else if (v.tier === 'auto' || v.tier === 'order' || v.tier === 'suggest' || v.tier === 'many') {
        const open = sqlite.prepare("SELECT reason FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(id) as { reason: string } | undefined;
        if (open?.reason === POSSIBLE_REFUND_REASON) continue;
        flagReview(sqlite, { txnId: id, reason: POSSIBLE_REFUND_REASON, assigneeId: defaultAssigneeForTxn(sqlite, id), note: questionNote(sqlite, v) });
        summary.asked++;
      }
    } catch (err) {
      console.error('[refunds] could not pair credit', id, err instanceof Error ? err.message : err);
    }
  }
  return summary;
}

/** The short reason shown under a question, such as "3 Netflix charges have this amount". */
function questionNote(sqlite: Database.Database, v: Assessment): string | null {
  const top = v.pick ? (sqlite.prepare('SELECT COALESCE(m.name, t.description) AS name FROM transactions t LEFT JOIN merchants m ON m.id = t.merchant_id WHERE t.id = ?').get(v.pick.id) as { name: string } | undefined)?.name : null;
  const equal = v.candidates.filter((c) => c.exact).length;
  if (top && equal > 1) return `${equal} ${top} charges have this amount`;
  if (top && v.tier === 'many') return `${v.candidates.length} ${top} charges could hold this`;
  if (top && v.candidates.length > 1) return `${v.candidates.length} ${top} charges could be refunded`;
  return top ? `Might refund ${top}` : null;
}

// ───────────────────────── reading state for the screens ─────────────────────────

/**
 * SQL for the Refunds filter, over transactions aliased `t`:
 *  need     — a credit with an open "Possible refund" question
 *  paired   — a credit linked to a purchase, or a purchase with a refund linked to it
 *  unpaired — a credit that can be linked by hand (any credit not filed or joined as a transfer) that is
 *             neither paired nor waiting on an answer; credits automatic pairing skips, such as payment apps
 *             and income-coded credits, are included so a misfiled refund can be found
 */
export function refundFilterSql(kind: 'need' | 'paired' | 'unpaired', t = 't'): string {
  const need = `EXISTS (SELECT 1 FROM transaction_reviews rq WHERE rq.transaction_id = ${t}.id AND rq.status = 'open' AND rq.reason = '${POSSIBLE_REFUND_REASON}')`;
  const asRefund = `EXISTS (SELECT 1 FROM refund_links rl WHERE rl.status = 'linked' AND rl.refund_transaction_id = ${t}.id)`;
  const asPurchase = `EXISTS (SELECT 1 FROM refund_links rl WHERE rl.status = 'linked' AND rl.purchase_transaction_id = ${t}.id)`;
  if (kind === 'need') return `(${t}.amount < 0 AND ${need})`;
  if (kind === 'paired') return `(${asRefund} OR ${asPurchase})`;
  return `(${t}.amount < 0 AND NOT ${asRefund} AND NOT ${need}
    AND NOT EXISTS (SELECT 1 FROM transfer_links tl WHERE tl.status = 'linked' AND (tl.from_transaction_id = ${t}.id OR tl.to_transaction_id = ${t}.id))
    AND NOT EXISTS (SELECT 1 FROM categories fc WHERE fc.id = ${t}.category_id AND fc.type = 'transfer'))`;
}

export function refundCounts(sqlite: Database.Database): { need: number; paired: number; unpaired: number } {
  const n = (kind: 'need' | 'paired' | 'unpaired') =>
    (sqlite.prepare(`SELECT COUNT(*) AS n FROM transactions t WHERE ${refundFilterSql(kind)}`).get() as { n: number }).n;
  return { need: n('need'), paired: n('paired'), unpaired: n('unpaired') };
}

export type RefundTag = 'refund' | 'refunded' | 'partly';

/** The row tag for each transaction id: "Refund" on a paired credit, "Refunded" / "Partly refunded" on its purchase. */
export function refundTags(sqlite: Database.Database, txnIds: number[]): Map<number, RefundTag> {
  const tags = new Map<number, RefundTag>();
  if (txnIds.length === 0) return tags;
  const marks = txnIds.map(() => '?').join(',');
  const asRefund = sqlite.prepare(`SELECT refund_transaction_id AS id FROM refund_links WHERE status = 'linked' AND refund_transaction_id IN (${marks})`).all(...txnIds) as { id: number }[];
  for (const r of asRefund) tags.set(r.id, 'refund');
  const asPurchase = sqlite.prepare(`
    SELECT rl.purchase_transaction_id AS id, SUM(rl.amount) AS covered, t.amount AS total
    FROM refund_links rl JOIN transactions t ON t.id = rl.purchase_transaction_id
    WHERE rl.status = 'linked' AND rl.purchase_transaction_id IN (${marks}) GROUP BY rl.purchase_transaction_id
  `).all(...txnIds) as { id: number; covered: number; total: number }[];
  for (const r of asPurchase) tags.set(r.id, r.covered >= r.total - EPS ? 'refunded' : 'partly');
  return tags;
}

/** Which of the given transactions are credits with an open "Possible refund" question. */
export function refundQuestionIds(sqlite: Database.Database, txnIds: number[]): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < txnIds.length; i += 500) {
    const chunk = txnIds.slice(i, i + 500);
    const rows = sqlite.prepare(
      `SELECT transaction_id AS id FROM transaction_reviews WHERE status = 'open' AND reason = '${POSSIBLE_REFUND_REASON}' AND transaction_id IN (${inList(chunk.length)})`,
    ).all(...chunk) as { id: number }[];
    for (const r of rows) out.add(r.id);
  }
  return out;
}
