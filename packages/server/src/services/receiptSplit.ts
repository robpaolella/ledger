import type Database from 'better-sqlite3';
import { getConfig } from './appConfig.js';
import { normalizeMerchantName } from './merchantNormalize.js';
import { allocateAmounts, itemNote } from './amazonItems.js';
import { validateSplits, saveSplits, type SplitInput } from './splits.js';
import { flagReview, resolveReview, defaultAssigneeForTxn } from './reviews.js';
import { trustedConfidence, fewShotExamples } from './llmCategorize.js';
import { categorizeItems, verifiedVision } from './receiptAi.js';

/**
 * Split a matched charge by its receipt's items (LEDG-41 receipt-splits).
 *
 * Each item's category comes from item memory for that store first, then the optional local AI model
 * (with the household's categories and past corrections), and otherwise waits for a person's pick.
 * One category sets the charge's category; several split it. An item's own discount stays with the
 * item; tax, whole-receipt coupons and fees are shared over the taxed items (or all items), and a
 * tip over all items, with cent leftovers going to the largest part so the parts equal the charge.
 *
 * Ledger never overwrites a category or split a person set. What a receipt made is recorded on its
 * match (split_kind/split_json) so Unmatch removes exactly that, and a later hand edit is left alone.
 */

export const SPLIT_AUTO_KEY = 'receipts.split_auto';
export const TAX_SHARE_KEY = 'receipts.tax_share';
export type TaxShare = 'taxed' | 'all';

/** A receipt's charge may exceed its total by this much when the receipt has a tip line (same allowance as matching). */
const TIP_ALLOWANCE = 1.3;
/** Items outside this share of the charge mean the lines were misread; a person looks instead. */
const ITEMS_MIN_SHARE = 0.5;
const ITEMS_MAX_SHARE = 1.05;
const EPS = 0.005;
/** Review-note text; the same word on every split a receipt makes. */
const REVIEW_NOTE = 'Split by receipt items';
/** A negative line with one of these words discounts the whole receipt, not the item above it. */
const WHOLE_RECEIPT_RE = /\b(?:order|basket|cart|entire|whole|transaction|receipt|member|loyalty|rewards?|store\s+coupon|manufacturer|total)\b/i;

export const splitAutoOn = (sqlite: Database.Database): boolean => getConfig(sqlite, SPLIT_AUTO_KEY) !== '0';
export const taxShareMode = (sqlite: Database.Database): TaxShare => (getConfig(sqlite, TAX_SHARE_KEY) === 'all' ? 'all' : 'taxed');

// ── Keys and item memory ────────────────────────────────────────────────────────────────────────

export const storeKey = (name: string | null): string => normalizeMerchantName(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** "DOVE DEO STICK 00123456" and "Dove Deo Stick" are one item: long digit runs (UPCs, SKUs) and punctuation are dropped. */
export const itemKey = (description: string): string =>
  description.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((t) => t && !/^\d{3,}$/.test(t)).join(' ');

export function rememberItem(sqlite: Database.Database, store: string | null, description: string, categoryId: number): void {
  const s = storeKey(store);
  const i = itemKey(description);
  if (!s || !i) return;
  sqlite.prepare(`
    INSERT INTO receipt_item_memory (store_key, item_key, category_id) VALUES (?, ?, ?)
    ON CONFLICT(store_key, item_key) DO UPDATE SET category_id = excluded.category_id, updated_at = CURRENT_TIMESTAMP
  `).run(s, i, categoryId);
}

function remembered(sqlite: Database.Database, store: string | null, description: string): number | null {
  const s = storeKey(store);
  const i = itemKey(description);
  if (!s || !i) return null;
  const row = sqlite.prepare('SELECT category_id FROM receipt_item_memory WHERE store_key = ? AND item_key = ?').get(s, i) as { category_id: number } | undefined;
  return row?.category_id ?? null;
}

// ── Reading the receipt ─────────────────────────────────────────────────────────────────────────

interface ReceiptFacts {
  id: number; store_name: string | null; total: number | null; tax: number | null; tip: number | null;
  card_charge: number | null; is_refund: number;
}
interface ItemRow {
  id: number; description: string; quantity: number | null; amount: number; taxed: number | null;
  category_id: number | null; category_source: string | null;
}
export interface SplitItem {
  /** The receipt_items row that carries the item's category. */
  rowId: number; description: string; quantity: number; net: number; taxed: boolean | null; categoryId: number | null;
  categorySource: 'remembered' | 'ai' | 'typed' | null;
}

const cents = (n: number): number => Math.round(n * 100);

/** A part's note: its item names, with a count only for whole-number quantities (a weight is not a count). */
const legNote = (items: SplitItem[]): string =>
  itemNote(items.map((i) => ({ title: i.description, quantity: Number.isInteger(i.quantity) ? i.quantity : 1 })));

/** Lines to items: a discount line goes with the item above it; a whole-receipt coupon or a free line stays out and is shared with the tax. */
export function itemsOf(sqlite: Database.Database, receipt: ReceiptFacts, rows: ItemRow[]): SplitItem[] {
  const items: SplitItem[] = [];
  for (const row of rows) {
    if (row.amount > 0) {
      const mem = row.category_source === 'typed' ? null : remembered(sqlite, receipt.store_name, row.description);
      items.push({
        rowId: row.id, description: row.description, quantity: row.quantity && row.quantity > 0 ? row.quantity : 1,
        net: cents(row.amount) / 100, taxed: row.taxed === null ? null : row.taxed === 1,
        categoryId: mem ?? row.category_id, categorySource: mem !== null ? 'remembered' : (row.category_source as SplitItem['categorySource']),
      });
    } else if (row.amount < 0 && items.length && !WHOLE_RECEIPT_RE.test(row.description)) {
      items[items.length - 1].net = (cents(items[items.length - 1].net) + cents(row.amount)) / 100;
    }
  }
  return items.filter((i) => i.net > 0);
}

export type Parts = { categoryId: number; amount: number; items: SplitItem[] }[];

/**
 * The split of one charge, in cents-exact dollars. `charge` is the positive amount paid. Returns null
 * when the lines cannot account for the charge (see ITEMS_MIN_SHARE).
 */
export function computeParts(
  charge: number, items: (SplitItem & { categoryId: number })[], receipt: { tax: number | null; tip: number | null }, mode: TaxShare,
): Parts | null {
  const itemsC = items.reduce((s, i) => s + cents(i.net), 0);
  const chargeC = cents(charge);
  if (!items.length || itemsC < chargeC * ITEMS_MIN_SHARE || itemsC > chargeC * ITEMS_MAX_SHARE) return null;
  const tipC = receipt.tip && receipt.tip > 0 ? cents(receipt.tip) : 0;
  const taxC = receipt.tax && receipt.tax > 0 ? cents(receipt.tax) : 0;
  // Fees and coupons with no line of their own are what is left of the charge.
  const otherC = chargeC - itemsC - tipC - taxC;

  // Tax is shared over the items the receipt marks taxed when it marks any; otherwise over every item.
  const marked = items.some((i) => i.taxed === true);
  const sharers = mode === 'taxed' && marked ? items.filter((i) => i.taxed === true) : items;
  const sharePool = (poolC: number, over: typeof items): Map<SplitItem, number> => {
    const out = new Map<SplitItem, number>(items.map((i) => [i, 0]));
    if (poolC === 0) return out;
    const shares = allocateAmounts(poolC / 100, over.map((i) => i.net));
    over.forEach((i, k) => out.set(i, cents(shares[k])));
    return out;
  };
  const taxShare = sharePool(taxC + otherC, sharers);
  const tipShare = sharePool(tipC, items);

  const buckets = new Map<number, { amountC: number; items: SplitItem[] }>();
  for (const i of items) {
    const b = buckets.get(i.categoryId) ?? { amountC: 0, items: [] };
    b.amountC += cents(i.net) + taxShare.get(i)! + tipShare.get(i)!;
    b.items.push(i);
    buckets.set(i.categoryId, b);
  }
  const parts = [...buckets].map(([categoryId, b]) => ({ categoryId, amount: b.amountC / 100, items: b.items }));
  // allocateAmounts' leftover cents make the pools exact, so the parts always sum to the charge; refuse anything else.
  if (parts.some((p) => p.amount <= 0) || parts.reduce((s, p) => s + cents(p.amount), 0) !== chargeC) return null;
  return parts;
}

// ── What a charge may take ──────────────────────────────────────────────────────────────────────

/** A charge splits by items only when it is what the receipt says was paid by card: its total, its card line, or a total plus a tip the receipt has a line for. */
export function chargeAgrees(r: ReceiptFacts, charge: number): boolean {
  if (r.total !== null && Math.abs(charge - r.total) <= EPS) return true;
  if (r.card_charge !== null && Math.abs(charge - r.card_charge) <= EPS) return true;
  return r.tip !== null && r.total !== null && charge > r.total && charge <= r.total * TIP_ALLOWANCE + EPS;
}

interface TxnState {
  id: number; amount: number; category_id: number | null; categorize_confidence: number | null; categorize_source: string | null;
  merchant_id: number | null; needs_review: number; splits: { category_id: number; amount: number; merchant_id: number | null; note: string | null }[];
}
function txnState(sqlite: Database.Database, txnId: number): TxnState | null {
  const t = sqlite.prepare('SELECT id, amount, category_id, categorize_confidence, categorize_source, merchant_id, needs_review FROM transactions WHERE id = ?').get(txnId) as Omit<TxnState, 'splits'> | undefined;
  if (!t) return null;
  const splits = sqlite.prepare('SELECT category_id, amount, merchant_id, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(txnId) as TxnState['splits'];
  return { ...t, splits };
}

interface MatchRow { transaction_id: number; split_kind: string | null; split_json: string | null; split_declined: number }
interface Made {
  kind: 'split' | 'category';
  categoryId?: number;
  legs?: { categoryId: number; amount: number; note: string | null }[];
  before: { categoryId: number | null; confidence: number | null; source: string | null; needsReview: number; splits: TxnState['splits'] };
  /** The Review item was opened by this split, so Unmatch may close it. */
  flagged: boolean;
}

/** True while the charge still reads exactly as the receipt left it. */
function untouched(t: TxnState, made: Made): boolean {
  if (made.kind === 'category') return t.splits.length === 0 && t.category_id === made.categoryId;
  const legs = made.legs ?? [];
  return t.category_id === null && t.splits.length === legs.length
    && t.splits.every((s, i) => s.category_id === legs[i].categoryId && Math.abs(s.amount - legs[i].amount) < EPS && (s.note ?? null) === legs[i].note);
}

/** A category or split a person set: a category with no recorded confidence, any split not made by a receipt, or a recorded correction or confirmation. */
function personSet(sqlite: Database.Database, t: TxnState): boolean {
  if (t.splits.length > 0) return true;
  if (t.category_id !== null && t.categorize_confidence === null) return true;
  return !!sqlite.prepare("SELECT 1 FROM category_feedback WHERE transaction_id = ? AND kind IN ('correction', 'confirmation') LIMIT 1").get(t.id);
}

// ── Status ──────────────────────────────────────────────────────────────────────────────────────

export type SplitState =
  | 'not_matched' | 'refund' | 'no_items' | 'applied' | 'categorized' | 'declined' | 'handled'
  | 'differs' | 'unreconciled' | 'needs_pick' | 'ready';

export interface SplitStatus {
  state: SplitState;
  /** Items still without a category (rows to pick for). */
  pickItems: { rowId: number; description: string; amount: number }[];
  /** Every item the receipt lists, with the category it would carry and where that came from. */
  items: { rowId: number; description: string; amount: number; categoryId: number | null; source: SplitItem['categorySource'] }[];
  /** The split this receipt would make, once every item has a category. */
  preview: { categoryId: number; amount: number; note: string }[] | null;
  /** The person-set category or split a receipt split would replace. */
  replaces: boolean;
}

function load(sqlite: Database.Database, receiptId: number) {
  const receipt = sqlite.prepare('SELECT id, store_name, total, tax, tip, card_charge, is_refund FROM receipts WHERE id = ?').get(receiptId) as ReceiptFacts | undefined;
  const match = sqlite.prepare('SELECT transaction_id, split_kind, split_json, split_declined FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as MatchRow | undefined;
  if (!receipt || !match) return null;
  const rows = sqlite.prepare('SELECT id, description, quantity, amount, taxed, category_id, category_source FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(receiptId) as ItemRow[];
  return { receipt, match, rows, txn: txnState(sqlite, match.transaction_id) };
}

export function splitStatus(sqlite: Database.Database, receiptId: number, opts: { explicit?: boolean } = {}): SplitStatus {
  const bare = (state: SplitState, extra: Partial<SplitStatus> = {}): SplitStatus => ({ state, items: [], pickItems: [], preview: null, replaces: false, ...extra });
  const l = load(sqlite, receiptId);
  if (!l || !l.txn) return bare('not_matched');
  const { receipt, match, rows, txn } = l;
  const made: Made | null = match.split_json ? JSON.parse(match.split_json) : null;
  if (made && untouched(txn, made)) return bare(made.kind === 'split' ? 'applied' : 'categorized');
  if (receipt.is_refund === 1 || txn.amount <= 0) return bare('refund');
  if (match.split_declined === 1 && !opts.explicit) return bare('declined');
  const items = itemsOf(sqlite, receipt, rows);
  if (!items.length) return bare('no_items');
  const listed = items.map((i) => ({ rowId: i.rowId, description: i.description, amount: i.net, categoryId: i.categoryId, source: i.categorySource }));
  const handled = !!made || personSet(sqlite, txn);
  if (!chargeAgrees(receipt, txn.amount)) return bare(handled ? 'handled' : 'differs', { items: listed, replaces: handled });
  const pickItems = items.filter((i) => i.categoryId === null).map((i) => ({ rowId: i.rowId, description: i.description, amount: i.net }));
  if (pickItems.length) return bare(handled ? 'handled' : 'needs_pick', { items: listed, pickItems, replaces: handled });
  const parts = computeParts(txn.amount, items as (SplitItem & { categoryId: number })[], receipt, taxShareMode(sqlite));
  if (!parts) return bare(handled ? 'handled' : 'unreconciled', { items: listed, replaces: handled });
  const preview = parts.map((p) => ({ categoryId: p.categoryId, amount: p.amount, note: legNote(p.items) }));
  return bare(handled ? 'handled' : 'ready', { items: listed, preview, replaces: handled });
}

/** Why a matched receipt belongs under Needs you for its split, or null. Only while Split by item automatically is on. */
export function splitHold(sqlite: Database.Database, receiptId: number): 'split_pick' | 'split_differs' | null {
  if (!splitAutoOn(sqlite)) return null;
  const { state } = splitStatus(sqlite, receiptId);
  if (state === 'needs_pick') return 'split_pick';
  return state === 'differs' || state === 'unreconciled' ? 'split_differs' : null;
}

// ── Making and taking back ──────────────────────────────────────────────────────────────────────

export type ApplyResult =
  | { ok: true; kind: 'split' | 'category' }
  | { ok: false; reason: 'not_matched' | 'not_ready' | 'person_set' };

/**
 * Write the split or the single category. A charge a person set is only replaced when `replace` is true,
 * which only a person asking to use the receipt's split passes.
 */
export function applyReceiptSplit(sqlite: Database.Database, receiptId: number, opts: { replace?: boolean } = {}): ApplyResult {
  return sqlite.transaction((): ApplyResult => {
    const l = load(sqlite, receiptId);
    if (!l || !l.txn) return { ok: false, reason: 'not_matched' };
    // An explicit apply is a person's ask, so it also makes a split they undid before.
    const status = splitStatus(sqlite, receiptId, { explicit: true });
    if (status.state === 'handled' && !opts.replace) return { ok: false, reason: 'person_set' };
    if (!status.preview) return { ok: false, reason: 'not_ready' };
    const { txn, receipt, match } = l;
    const prior: Made | null = match.split_json ? JSON.parse(match.split_json) : null;
    // A receipt re-splitting its own earlier result keeps the state from before the first one.
    const before: Made['before'] = prior && untouched(txn, prior) ? prior.before : {
      categoryId: txn.category_id, confidence: txn.categorize_confidence, source: txn.categorize_source,
      needsReview: txn.needs_review, splits: txn.splits,
    };
    const items = itemsOf(sqlite, receipt, l.rows) as (SplitItem & { categoryId: number })[];
    const parts = computeParts(txn.amount, items, receipt, taxShareMode(sqlite))!;
    const confidence = trustedConfidence(1);
    const openManual = !!sqlite.prepare("SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open' AND reason = 'manual'").get(txn.id);
    const reviewWasOpen = !!sqlite.prepare("SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open'").get(txn.id);

    let made: Made;
    if (parts.length === 1) {
      sqlite.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(txn.id);
      sqlite.prepare("UPDATE transactions SET category_id = ?, categorize_confidence = ?, categorize_source = 'receipt' WHERE id = ?").run(parts[0].categoryId, confidence, txn.id);
      made = { kind: 'category', categoryId: parts[0].categoryId, before, flagged: !reviewWasOpen };
    } else {
      const legs: SplitInput[] = parts.map((p) => ({ categoryId: p.categoryId, amount: p.amount, note: legNote(p.items) }));
      if (validateSplits(legs, txn.amount) !== null) return { ok: false, reason: 'not_ready' };
      sqlite.prepare("UPDATE transactions SET category_id = NULL, categorize_confidence = NULL, categorize_source = 'receipt' WHERE id = ?").run(txn.id);
      saveSplits(txn.id, legs, txn.merchant_id);
      made = { kind: 'split', legs: legs.map((s) => ({ categoryId: s.categoryId, amount: s.amount, note: s.note ?? null })), before, flagged: !reviewWasOpen };
    }
    // Results land in Review like Amazon splits; a person's own flag is kept.
    if (!reviewWasOpen && !openManual) {
      flagReview(sqlite, { txnId: txn.id, reason: 'auto_low_confidence', assigneeId: defaultAssigneeForTxn(sqlite, txn.id), note: REVIEW_NOTE });
    }
    sqlite.prepare('UPDATE receipt_matches SET split_kind = ?, split_json = ?, split_declined = 0 WHERE receipt_id = ?').run(made.kind, JSON.stringify(made), receiptId);
    return { ok: true, kind: made.kind };
  })();
}

/**
 * Take back what the receipt made, if the charge still reads as it left it: the earlier category or
 * split returns and the Review item the split opened closes. A charge a person has since edited stays
 * as they left it. `decline` also stops it being made again by itself (the person's Undo split).
 */
export function undoReceiptSplit(sqlite: Database.Database, receiptId: number, opts: { decline?: boolean; userId?: number | null } = {}): boolean {
  return sqlite.transaction(() => {
    const l = load(sqlite, receiptId);
    if (!l || !l.txn) return false;
    const made: Made | null = l.match.split_json ? JSON.parse(l.match.split_json) : null;
    if (made && untouched(l.txn, made)) {
      const id = l.txn.id;
      sqlite.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(id);
      sqlite.prepare('UPDATE transactions SET category_id = ?, categorize_confidence = ?, categorize_source = ? WHERE id = ?')
        .run(made.before.categoryId, made.before.confidence, made.before.source, id);
      const insert = sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, merchant_id, note) VALUES (?, ?, ?, ?, ?)');
      for (const s of made.before.splits) insert.run(id, s.category_id, s.amount, s.merchant_id, s.note);
      if (made.flagged) resolveReview(sqlite, { txnId: id, resolvedBy: opts.userId ?? null });
    }
    const had = !!made;
    sqlite.prepare('UPDATE receipt_matches SET split_kind = NULL, split_json = NULL, split_declined = ? WHERE receipt_id = ?').run(opts.decline ? 1 : 0, receiptId);
    return had || !!opts.decline;
  })();
}

// ── Categories for the items ────────────────────────────────────────────────────────────────────

/** A person's pick for one item: it becomes the item's category and is remembered for that store. */
export function pickItemCategory(sqlite: Database.Database, receiptId: number, rowId: number, categoryId: number): boolean {
  const row = sqlite.prepare('SELECT i.id, i.description, r.store_name FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id WHERE i.id = ? AND i.receipt_id = ?')
    .get(rowId, receiptId) as { id: number; description: string; store_name: string | null } | undefined;
  if (!row) return false;
  sqlite.transaction(() => {
    sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE id = ?").run(categoryId, rowId);
    rememberItem(sqlite, row.store_name, row.description, categoryId);
  })();
  return true;
}

const aiInflight = new Set<number>();

/** Ask the optional model about the items that still have no category. It only adds: any failure leaves them waiting for a pick. */
async function categorizeWithAi(sqlite: Database.Database, receiptId: number): Promise<void> {
  const l = load(sqlite, receiptId);
  if (!l) return;
  const missing = itemsOf(sqlite, l.receipt, l.rows).filter((i) => i.categoryId === null);
  if (!missing.length) return;
  const cfg = await verifiedVision(sqlite);
  if (!cfg) return;
  const merchantIds = (sqlite.prepare('SELECT merchant_id FROM transactions WHERE id = ?').get(l.match.transaction_id) as { merchant_id: number | null } | undefined)?.merchant_id;
  const examples = fewShotExamples(sqlite, merchantIds ? [merchantIds] : []);
  const picks = await categorizeItems(sqlite, cfg, l.receipt.store_name, missing.map((i) => ({ key: i.rowId, description: i.description, amount: i.net })), examples);
  const set = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'ai' WHERE id = ? AND category_id IS NULL");
  for (const [rowId, categoryId] of picks) set.run(categoryId, rowId);
}

/**
 * The automatic step for one matched receipt: categorize the items, then split if everything is
 * settled. Does nothing when Split by item automatically is off, when a person undid the split, or
 * when a person's own category or split is on the charge. Never throws.
 */
export async function autoSplitReceipt(sqlite: Database.Database, receiptId: number): Promise<void> {
  if (aiInflight.has(receiptId)) return;
  aiInflight.add(receiptId);
  try {
    if (!splitAutoOn(sqlite)) return;
    const first = splitStatus(sqlite, receiptId);
    if (first.state === 'needs_pick') {
      await categorizeWithAi(sqlite, receiptId);
    }
    const now = splitStatus(sqlite, receiptId);
    if (now.state === 'ready') applyReceiptSplit(sqlite, receiptId);
  } catch (err) {
    console.error(`[receipts] splitting receipt ${receiptId} failed:`, err instanceof Error ? err.message : err);
  } finally {
    aiInflight.delete(receiptId);
  }
}

/**
 * The step for a receipt that was just matched, read again or corrected: its split follows its items. A
 * split the receipt made earlier and nobody has touched is taken back first when the items no longer
 * give the same split, so the new one starts from the charge's original state.
 */
export function autoSplitSoon(sqlite: Database.Database, receiptId: number): void {
  if (!splitAutoOn(sqlite)) return;
  const l = load(sqlite, receiptId);
  if (!l) return;
  if (l.match.split_json && l.txn) {
    const made: Made = JSON.parse(l.match.split_json);
    if (untouched(l.txn, made)) {
      const items = itemsOf(sqlite, l.receipt, l.rows);
      const parts = items.length && items.every((i) => i.categoryId !== null)
        ? computeParts(l.txn.amount, items as (SplitItem & { categoryId: number })[], l.receipt, taxShareMode(sqlite)) : null;
      const now = parts && parts.length > 1
        ? JSON.stringify(parts.map((p) => [p.categoryId, p.amount, legNote(p.items)]))
        : parts ? JSON.stringify([[parts[0].categoryId]]) : null;
      const was = made.kind === 'split' ? JSON.stringify(made.legs!.map((g) => [g.categoryId, g.amount, g.note])) : JSON.stringify([[made.categoryId]]);
      if (now === was) return;
      undoReceiptSplit(sqlite, receiptId);
    }
  }
  void autoSplitReceipt(sqlite, receiptId);
}

/** Every matched receipt still waiting for its split, for when the switch is turned on or the model becomes available. */
export function sweepReceiptSplits(sqlite: Database.Database): void {
  const ids = sqlite.prepare('SELECT receipt_id FROM receipt_matches WHERE split_kind IS NULL AND split_declined = 0').all() as { receipt_id: number }[];
  for (const { receipt_id } of ids) autoSplitSoon(sqlite, receipt_id);
}

// ── Learning from a person's correction ─────────────────────────────────────────────────────────

/** An item's description as itemNote writes it: "2× Milk" is Milk; a truncated tail is not an item. */
const noteTokens = (note: string): string[] => note.split('; ').map((t) => t.replace(/^\d+×\s*/, '').trim()).filter((t) => t && !t.endsWith('…'));

/**
 * A person corrected the category of a receipt-made split's part (or of the single category the receipt
 * set): the items it lists are remembered for the store under the corrected category, and the receipt's
 * items carry it. Never throws.
 */
export function learnFromCorrection(sqlite: Database.Database, txnId: number, corrected: { categoryId: number; note?: string | null }[]): void {
  try {
    const m = sqlite.prepare('SELECT receipt_id, split_kind FROM receipt_matches WHERE transaction_id = ?').get(txnId) as { receipt_id: number; split_kind: string | null } | undefined;
    if (!m || !m.split_kind) return;
    const rows = sqlite.prepare('SELECT i.id, i.description, r.store_name FROM receipt_items i JOIN receipts r ON r.id = i.receipt_id WHERE i.receipt_id = ? AND i.amount > 0').all(m.receipt_id) as { id: number; description: string; store_name: string | null }[];
    sqlite.transaction(() => {
      for (const part of corrected) {
        const names = part.note ? new Set(noteTokens(part.note)) : null;
        for (const row of rows) {
          // A single-category correction names no items: it speaks for all of them.
          if (names && !names.has(row.description)) continue;
          sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE id = ?").run(part.categoryId, row.id);
          rememberItem(sqlite, row.store_name, row.description, part.categoryId);
        }
      }
    })();
  } catch (err) {
    console.error(`[receipts] learning from correction on transaction ${txnId} failed:`, err instanceof Error ? err.message : err);
  }
}
