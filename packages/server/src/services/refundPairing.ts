import type Database from 'better-sqlite3';
import { normalizeMerchantName } from './merchantNormalize.js';
import { detectTransferSignal, type AccountTokens } from './transferSignal.js';
import { getConfig, setConfig } from './appConfig.js';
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

/** The name with refund wording removed, cleaned the way an import cleans a merchant. */
function sellerKey(text: string): string {
  const stripped = text.replace(REFUND_WORDS, ' ').replace(/[,.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return normalizeMerchantName(stripped).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Whether two statement texts name one seller: equal once refund words are
 * removed and merchant cleanup is applied. A longer name that begins with the
 * shorter at a word boundary also agrees ("Home Depot" / "Home Depot Garden").
 */
export function sellerNamesAgree(a: string, b: string): boolean {
  const x = sellerKey(a);
  const y = sellerKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.startsWith(`${short} `);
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
  const rank = (c: Candidate) => (c.order ? 100 : 0) + (c.exact ? 4 : c.legCategory != null ? 3 : 0) + (c.sameAccount ? 2 : 0);
  cands.sort((x, y) => rank(y) - rank(x) || x.days - y.days || y.id - x.id);

  const byOrder = cands.find((c) => c.order);
  if (byOrder) return { tier: 'order', reason: 'Amazon order number on both charges', candidates: cands, pick: byOrder };
  if (credit.amazonOrder) return none('none', 'Amazon order has no purchase in Ledger', cands);

  const exactSame = cands.filter((c) => c.exact && c.sameAccount);
  if (exactSame.length === 1) {
    // A larger charge from the same seller could hold this as a partial refund:
    // automatic only when that reading would file it the same way.
    const only = exactSame[0];
    const rivals = cands.filter((c) => c.sameAccount && !c.exact);
    const sameFiling = rivals.every((c) => !c.split && !only.split && c.categoryId === only.categoryId);
    if (sameFiling) {
      return { tier: 'auto', reason: rivals.length ? 'only same-amount charge; larger ones share its category' : 'only same-seller, same-account, same-amount charge', candidates: cands, pick: only };
    }
    return { tier: 'suggest', reason: 'one same-amount charge, but larger ones in other categories could hold it', candidates: cands, pick: only };
  }
  if (exactSame.length > 1) return { tier: 'suggest', reason: `${exactSame.length} equal charges`, candidates: cands, pick: exactSame[0] };

  const sameAccount = cands.filter((c) => c.sameAccount);
  // Another account only when the amount is the whole charge: a partial amount elsewhere is a guess.
  const pool = sameAccount.length ? sameAccount : cands.filter((c) => c.exact);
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

/** Order number of an Amazon purchase row, from its order match. */
function purchaseOrderMap(sqlite: Database.Database): Map<number, string> {
  const map = new Map<number, string>();
  const rows = sqlite.prepare('SELECT transaction_id, order_number FROM amazon_matches').all() as { transaction_id: number; order_number: string }[];
  for (const r of rows) map.set(r.transaction_id, r.order_number);
  return map;
}

/**
 * Order number of an Amazon refund credit: the one refund charge of the same size
 * posted within a few days of it. Zero or several charges say nothing.
 */
function refundOrder(sqlite: Database.Database, credit: { date: string; amount: number }): string | null {
  const rows = sqlite.prepare(`
    SELECT DISTINCT order_number FROM amazon_charges
    WHERE is_refund = 1 AND order_number IS NOT NULL AND ABS(ABS(amount) - ?) < 0.005
      AND julianday(?) - julianday(charge_date) BETWEEN -3 AND 4
  `).all(Math.abs(credit.amount), credit.date) as { order_number: string }[];
  return rows.length === 1 ? rows[0].order_number : null;
}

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

const transferLinkedIds = (sqlite: Database.Database): Set<number> => new Set(
  (sqlite.prepare("SELECT from_transaction_id f, to_transaction_id t FROM transfer_links WHERE status = 'linked'").all() as { f: number; t: number }[])
    .flatMap((l) => [l.f, l.t]),
);

/** Purchases within reach of a credit, with what earlier refunds already cover. */
function loadPurchases(sqlite: Database.Database, credit: RawRow): PurchaseRow[] {
  const from = new Date(day(credit.date) * 86400000 - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const raws = sqlite.prepare(`${SELECT_ROW} WHERE t.amount > 0 AND t.date >= ? AND t.date <= ? AND t.id != ?`).all(from, credit.date, credit.id) as RawRow[];
  const orders = purchaseOrderMap(sqlite);
  const rows = hydrate(sqlite, raws, (r) => orders.get(r.id) ?? null);
  const refunded = new Map<number, number>();
  for (const r of sqlite.prepare("SELECT purchase_transaction_id p, SUM(amount) s FROM refund_links WHERE status = 'linked' GROUP BY p").all() as { p: number; s: number }[]) refunded.set(r.p, r.s);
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
  const [credit] = hydrate(sqlite, [raw], (r) => refundOrder(sqlite, r));
  const declined = new Set(
    (sqlite.prepare("SELECT purchase_transaction_id p FROM refund_links WHERE status = 'declined' AND refund_transaction_id = ? AND purchase_transaction_id IS NOT NULL").all(creditId) as { p: number }[]).map((r) => r.p),
  );
  const v = scoreRefund(credit, loadPurchases(sqlite, raw), { ...accountTokens(sqlite), declined, transferLinked: transferLinkedIds(sqlite) });
  return v;
}

/** The category a credit takes from `purchaseId` for `amount`, or null to leave it as it is. */
export function categoryToCopy(sqlite: Database.Database, purchaseId: number, amount: number): number | null {
  const legs = sqlite.prepare('SELECT category_id, amount FROM transaction_splits WHERE transaction_id = ?').all(purchaseId) as { category_id: number; amount: number }[];
  if (legs.length > 0) return legs.find((l) => Math.abs(l.amount - Math.abs(amount)) <= EPS)?.category_id ?? null;
  const row = sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(purchaseId) as { category_id: number | null } | undefined;
  return row?.category_id ?? null;
}

const creditAmount = (sqlite: Database.Database, id: number): number => (sqlite.prepare('SELECT amount FROM transactions WHERE id = ?').get(id) as { amount: number }).amount;

export type LinkError = 'not-a-credit' | 'not-a-purchase' | 'too-large' | 'before-purchase' | 'declined-credit' | 'transfer' | 'not-found';

/**
 * Pair a credit with a purchase. Both rows keep their date and amount. The credit
 * takes the purchase's category (or an equal split part's), remembering its own;
 * a credit that already has splits keeps them. Any open question about the credit
 * is answered.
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
  if (transferLinkedIds(sqlite).has(creditId)) return { ok: false, error: 'transfer' };
  if (purchase.date > credit.date) return { ok: false, error: 'before-purchase' };
  const size = Math.abs(credit.amount);

  return sqlite.transaction(() => {
    // Room left on the purchase, not counting this credit's own current pair.
    const covered = (sqlite.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS s FROM refund_links WHERE status = 'linked' AND purchase_transaction_id = ? AND refund_transaction_id != ?",
    ).get(purchaseId, creditId) as { s: number }).s;
    if (size > purchase.amount - covered + EPS) return { ok: false as const, error: 'too-large' as const };
    // Re-pairing frees the credit's current purchase first, so the category it
    // had before that pair is what this one remembers.
    unlinkRefund(sqlite, { creditId, decline: false });
    const own = sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(creditId) as { category_id: number | null };
    const hasOwnSplits = !!sqlite.prepare('SELECT 1 FROM transaction_splits WHERE transaction_id = ?').get(creditId);
    const copy = hasOwnSplits ? null : categoryToCopy(sqlite, purchaseId, credit.amount);
    const copied = copy != null && copy !== own.category_id;
    // The credit's own category comes back on Unlink; a pair made again after a decline keeps no stale snapshot.
    sqlite.prepare(`
      INSERT INTO refund_links (purchase_transaction_id, refund_transaction_id, amount, linked_by, status, category_before, category_copied)
      VALUES (?, ?, ?, ?, 'linked', ?, ?)
      ON CONFLICT(purchase_transaction_id, refund_transaction_id) WHERE purchase_transaction_id IS NOT NULL DO UPDATE SET
        status = 'linked', linked_by = excluded.linked_by, amount = excluded.amount,
        category_before = excluded.category_before, category_copied = excluded.category_copied, unlinked_at = NULL
    `).run(purchaseId, creditId, size, by, own.category_id, copied ? 1 : 0);
    // A "none of these" no longer applies once the credit is paired.
    sqlite.prepare('DELETE FROM refund_links WHERE refund_transaction_id = ? AND purchase_transaction_id IS NULL').run(creditId);
    if (copied) sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(copy, creditId);
    // Pairing answers the question; an uncategorized credit that got no category stays in Review.
    if (!isUncategorized(sqlite, creditId)) resolveReview(sqlite, { txnId: creditId, resolvedBy: userId });
    return { ok: true as const, categoryId: copied ? copy : own.category_id, copied };
  })();
}

/**
 * Take a credit back out of its pair. Restores the category pairing replaced
 * and, unless `decline` is false, records the pair as declined so Ledger never
 * suggests that purchase for this credit again.
 */
export function unlinkRefund(sqlite: Database.Database, opts: { creditId: number; decline?: boolean }): { purchaseId: number; categoryId: number | null } | null {
  const link = sqlite.prepare("SELECT id, purchase_transaction_id AS purchaseId, category_before AS before, category_copied AS copied FROM refund_links WHERE status = 'linked' AND refund_transaction_id = ?")
    .get(opts.creditId) as { id: number; purchaseId: number; before: number | null; copied: number } | undefined;
  if (!link) return null;
  return sqlite.transaction(() => {
    sqlite.prepare("UPDATE refund_links SET status = 'declined', unlinked_at = datetime('now') WHERE id = ?").run(link.id);
    if (opts.decline === false) sqlite.prepare('DELETE FROM refund_links WHERE id = ?').run(link.id);
    // Restore only when pairing changed it and the person has not re-filed the credit since.
    const now = (sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(opts.creditId) as { category_id: number | null }).category_id;
    const restored = link.copied === 1 && now === categoryToCopy(sqlite, link.purchaseId, creditAmount(sqlite, opts.creditId));
    if (restored) sqlite.prepare('UPDATE transactions SET category_id = ? WHERE id = ?').run(link.before, opts.creditId);
    // A credit left with no category goes back to Review like any other uncategorized row.
    if (isUncategorized(sqlite, opts.creditId)) {
      flagReview(sqlite, { txnId: opts.creditId, reason: 'auto_uncategorized', assigneeId: defaultAssigneeForTxn(sqlite, opts.creditId) });
    }
    return { purchaseId: link.purchaseId, categoryId: restored ? link.before : now };
  })();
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
    if (!isUncategorized(sqlite, creditId)) resolveReview(sqlite, { txnId: creditId, resolvedBy: userId });
  })();
}

/** Does this credit have a standing answer (paired, or "none of these")? */
const answered = (sqlite: Database.Database, creditId: number): boolean => !!sqlite.prepare(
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

/** Credits dated on or after `since` that could be refunds, for a scan after a sync or import. */
export function creditsSince(sqlite: Database.Database, since: string): number[] {
  return (sqlite.prepare(`
    SELECT t.id FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.amount < 0 AND t.date >= ? AND (c.type IS NULL OR c.type = 'expense')
    ORDER BY t.date, t.id
  `).all(since) as { id: number }[]).map((r) => r.id);
}

// ───────────────────────── reading state for the screens ─────────────────────────

/** Texts that mark a credit as money from a person or payment app, never a seller's refund. */
const RAIL_SQL = `(LOWER(COALESCE({t}.description, '') || ' ' || COALESCE({t}.bank_description, '')) LIKE '%venmo%'
  OR LOWER(COALESCE({t}.description, '') || ' ' || COALESCE({t}.bank_description, '')) LIKE '%zelle%'
  OR LOWER(COALESCE({t}.description, '') || ' ' || COALESCE({t}.bank_description, '')) LIKE '%cash app%'
  OR LOWER(COALESCE({t}.description, '') || ' ' || COALESCE({t}.bank_description, '')) LIKE '%apple cash%')`;

/**
 * SQL for the Refunds filter, over transactions aliased `t`:
 *  need     — a credit with an open "Possible refund" question
 *  paired   — a credit linked to a purchase, or a purchase with a refund linked to it
 *  unpaired — a credit Ledger could pair that is neither paired nor waiting on an answer
 */
export function refundFilterSql(kind: 'need' | 'paired' | 'unpaired', t = 't'): string {
  const need = `EXISTS (SELECT 1 FROM transaction_reviews rq WHERE rq.transaction_id = ${t}.id AND rq.status = 'open' AND rq.reason = '${POSSIBLE_REFUND_REASON}')`;
  const asRefund = `EXISTS (SELECT 1 FROM refund_links rl WHERE rl.status = 'linked' AND rl.refund_transaction_id = ${t}.id)`;
  const asPurchase = `EXISTS (SELECT 1 FROM refund_links rl WHERE rl.status = 'linked' AND rl.purchase_transaction_id = ${t}.id)`;
  if (kind === 'need') return `(${t}.amount < 0 AND ${need})`;
  if (kind === 'paired') return `(${asRefund} OR ${asPurchase})`;
  return `(${t}.amount < 0 AND NOT ${asRefund} AND NOT ${need}
    AND NOT EXISTS (SELECT 1 FROM transfer_links tl WHERE tl.status = 'linked' AND (tl.from_transaction_id = ${t}.id OR tl.to_transaction_id = ${t}.id))
    AND NOT EXISTS (SELECT 1 FROM categories fc WHERE fc.id = ${t}.category_id AND fc.type IN ('transfer', 'income'))
    AND NOT ${RAIL_SQL.replace(/\{t\}/g, t)})`;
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
