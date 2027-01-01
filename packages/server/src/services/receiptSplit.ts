import type Database from 'better-sqlite3';
import { getConfig } from './appConfig.js';
import { normalizeMerchantName } from './merchantNormalize.js';
import { allocateAmounts, itemNote } from './amazonItems.js';
import { validateSplits, saveSplits, type SplitInput } from './splits.js';
import { flagReview, reopenReview, resolveReview, defaultAssigneeForTxn } from './reviews.js';
import { trustedConfidence, fewShotExamples } from './llmCategorize.js';
import { categorizeItems, verifiedVision } from './receiptAi.js';
import { FEE_LINE_RE } from './receiptParser.js';
import { RECOVERABLE_UNMATCHED } from '../db/migrate-receipt-splits.js';

type Vision = NonNullable<Awaited<ReturnType<typeof verifiedVision>>>;

/**
 * Split a matched charge by its receipt's items (LEDG-41 receipt-splits).
 *
 * Each item's category comes from item memory for that store first, then the optional local AI model
 * (with the household's categories and past corrections), and otherwise waits for a person's pick.
 * One category sets the charge's category; several split it. An item's own discount stays with the
 * item; tax, whole-receipt coupons and fees are shared over the taxed items (or all items), and a
 * tip over all items, with cent leftovers going to the largest category part so the parts equal the
 * charge. A refund receipt splits the matching credit the same way, with signed parts.
 *
 * Ledger never overwrites a category or split a person set. What a receipt made is recorded on its
 * match (split_kind/split_json: the legs as written, with the receipt rows each carries) and what it
 * replaced in receipt_split_before, so Undo split and Unmatch put back exactly that, and a later
 * hand edit, which is detected by comparing the charge with what was written, is left alone.
 */

export const SPLIT_AUTO_KEY = 'receipts.split_auto';
export const TAX_SHARE_KEY = 'receipts.tax_share';
export type TaxShare = 'taxed' | 'all';

/** A receipt's charge may exceed its total by this much when the receipt has a tip line (same allowance as matching). */
const TIP_ALLOWANCE = 1.3;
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
  id: number; store_name: string | null; total: number | null; subtotal: number | null; tax: number | null; tip: number | null;
  card_charge: number | null;
}
interface ItemRow {
  id: number; description: string; quantity: number | null; amount: number; taxed: number | null;
  category_id: number | null; category_source: string | null; after_subtotal: number;
}
export interface SplitItem {
  /** The receipt_items row that carries the item's category. */
  rowId: number; description: string; quantity: number; net: number; taxed: boolean | null; categoryId: number | null;
  categorySource: 'remembered' | 'ai' | 'typed' | null;
}
/** What the lines of a receipt come to: its items, and the cents of discounts that belong to no item. */
export interface Lines { items: SplitItem[]; couponsC: number; /** The part of couponsC that is fees printed below the subtotal, which the subtotal does not count. */ lateFeesC: number }

const cents = (n: number): number => Math.round(n * 100);

/** A part's note: its item names, with a count only for whole-number quantities (a weight is not a count). */
const legNote = (items: SplitItem[]): string =>
  itemNote(items.map((i) => ({ title: i.description, quantity: Number.isInteger(i.quantity) ? i.quantity : 1 })));

/**
 * Lines to items: a discount line goes with the item above it; a whole-receipt coupon, or a discount
 * that takes its item to nothing, is shared with the tax instead.
 */
export function readLines(sqlite: Database.Database, receipt: ReceiptFacts, rows: ItemRow[]): Lines {
  const items: SplitItem[] = [];
  let couponsC = 0;
  let lateFeesC = 0;
  for (const row of rows) {
    // A printed fee belongs to no item, whether the receipt lists it above its subtotal or below it, so it is shared like tax.
    if (row.amount > 0 && FEE_LINE_RE.test(row.description)) { couponsC += cents(row.amount); if (row.after_subtotal === 1) lateFeesC += cents(row.amount); }
    else if (row.amount > 0) {
      const mem = row.category_source === 'typed' ? null : remembered(sqlite, receipt.store_name, row.description);
      items.push({
        rowId: row.id, description: row.description, quantity: row.quantity && row.quantity > 0 ? row.quantity : 1,
        net: cents(row.amount) / 100, taxed: row.taxed === null ? null : row.taxed === 1,
        categoryId: mem ?? row.category_id, categorySource: mem !== null ? 'remembered' : (row.category_source as SplitItem['categorySource']),
      });
    } else if (row.amount < 0) {
      if (items.length && !WHOLE_RECEIPT_RE.test(row.description)) items[items.length - 1].net = (cents(items[items.length - 1].net) + cents(row.amount)) / 100;
      else couponsC += cents(row.amount);
    }
  }
  const kept = items.filter((i) => i.net > 0);
  for (const gone of items.filter((i) => i.net <= 0)) couponsC += cents(gone.net);
  return { items: kept, couponsC, lateFeesC };
}

export type Parts = { categoryId: number; amount: number; items: SplitItem[] }[];

/**
 * The split of one charge, in cents-exact dollars. `charge` is the positive amount paid (or refunded).
 * Returns null when the lines cannot account for it: the receipt's total must hold the items, fees,
 * discounts, tax and (when it says so) the tip, and the charge must be that total, plus a tip the
 * receipt has a line for, or a card payment for part of it. Only a part of the bill left for another
 * tender is shared like tax; an unexplained remainder is never a fee.
 * Every shared amount goes out by category, so a cent of rounding lands on the largest category part.
 */
export function computeParts(
  charge: number, lines: { items: (SplitItem & { categoryId: number })[]; couponsC: number; lateFeesC?: number },
  receipt: { total: number | null; subtotal: number | null; tax: number | null; tip: number | null; card_charge?: number | null }, mode: TaxShare,
): Parts | null {
  const { items, couponsC, lateFeesC = 0 } = lines;
  if (!items.length) return null;
  const chargeC = cents(charge);
  const itemsC = items.reduce((s, i) => s + cents(i.net), 0);
  let taxC = receipt.tax && receipt.tax > 0 ? cents(receipt.tax) : 0;
  const printedTipC = receipt.tip && receipt.tip > 0 ? cents(receipt.tip) : 0;
  let tipC: number;
  if (receipt.total === null) {
    // Without a total there is no bill to reconcile. A card payment above what the lines explain has no explanation to share; one
    // below it is the part of the bill paid by card, and the subtotal must then agree with the items.
    tipC = printedTipC;
    const restC = chargeC - itemsC - couponsC - taxC - tipC;
    if (restC > 1) return null;
    const subC = receipt.subtotal === null ? null : cents(receipt.subtotal);
    if (restC < -1 && (subC === null || (Math.abs(subC - itemsC) > 1 && Math.abs(subC - itemsC - couponsC + lateFeesC) > 1))) return null;
  } else {
    // The bill first: the total holds the items, fees, discounts and tax, plus the tip when the receipt says so. Money
    // beyond that is unexplained (never a fee), unless the receipt prints no tax and the gap is that tax.
    const totalC = cents(receipt.total);
    const gapC = totalC - itemsC - couponsC - taxC;
    let includedC = 0;
    if (printedTipC > 0 && Math.abs(gapC - printedTipC) <= 1) includedC = printedTipC;
    else if (Math.abs(gapC) > 1) {
      // An unprinted tax is inferred only with evidence the merchandise is all there: a printed subtotal that equals the items,
      // fees and discounts it counts (a fee printed below it is not counted), and no printed tip whose share of the gap is unknowable.
      const subC = receipt.subtotal === null ? null : cents(receipt.subtotal);
      const linesAgree = subC !== null && Math.abs(subC - itemsC - (couponsC - lateFeesC)) <= 1;
      if (receipt.tax !== null || gapC < 0 || !linesAgree || printedTipC > 0) return null;
      taxC += gapC;
    }
    const paidC = receipt.card_charge === null || receipt.card_charge === undefined ? totalC : cents(receipt.card_charge);
    if (paidC < totalC - 1) {
      // A card payment for part of the bill: the part is shared like the whole.
      if (Math.abs(chargeC - paidC) > 1) return null;
      tipC = includedC;
    } else {
      // The tip actually paid: the one inside the total, or what the charge adds to it.
      const extraC = chargeC - totalC;
      if (includedC > 0) {
        if (Math.abs(extraC) > 1) return null;
        tipC = includedC;
      } else if (Math.abs(extraC) <= 1) tipC = 0;
      else if (extraC > 0 && receipt.tip !== null && (printedTipC === 0 || Math.abs(extraC - printedTipC) <= 1)) tipC = extraC;
      else return null;
    }
  }
  const restC = chargeC - itemsC - couponsC - taxC - tipC;

  const marked = items.some((i) => i.taxed === true);
  const sharers = mode === 'taxed' && marked ? items.filter((i) => i.taxed === true) : items;
  const spread = (poolC: number, over: typeof items): Map<number, number> => {
    const base = new Map<number, number>();
    for (const i of over) base.set(i.categoryId, (base.get(i.categoryId) ?? 0) + cents(i.net));
    // In category order, so the cent a pool leaves goes to the same category whichever way the lines are listed.
    const cats = [...base.keys()].sort((a, b) => a - b);
    const shares = allocateAmounts(poolC / 100, cats.map((c) => base.get(c)! / 100));
    return new Map(cats.map((c, k) => [c, cents(shares[k])]));
  };
  const shared = spread(taxC + couponsC + restC, sharers);
  const tipped = spread(tipC, items);

  const buckets = new Map<number, { amountC: number; items: SplitItem[] }>();
  for (const i of items) {
    const b = buckets.get(i.categoryId) ?? { amountC: 0, items: [] };
    b.amountC += cents(i.net);
    b.items.push(i);
    buckets.set(i.categoryId, b);
  }
  const parts = [...buckets].map(([categoryId, b]) => ({
    categoryId, amount: (b.amountC + (shared.get(categoryId) ?? 0) + (tipped.get(categoryId) ?? 0)) / 100, items: b.items,
  }));
  // The pools are exact, so the parts always sum to the charge; refuse anything else.
  if (parts.some((p) => p.amount <= 0) || parts.reduce((s, p) => s + cents(p.amount), 0) !== chargeC) return null;
  return parts;
}

/** The legs a set of parts becomes on a charge: positive on a purchase, negative on a refund's credit. */
const legsOf = (parts: Parts, sign: 1 | -1): SplitInput[] => parts.map((p) => ({ categoryId: p.categoryId, amount: (sign * cents(p.amount)) / 100, note: legNote(p.items) }));

// ── What a charge may take ──────────────────────────────────────────────────────────────────────

/**
 * A charge splits by items only when it is what the receipt says was paid by card: the card payment
 * when the receipt prints one, else the total; or that plus a tip the receipt has a line for. A
 * written tip must be exactly what the charge adds to the total, unless the receipt's total already includes it; a blank tip line allows any tip up
 * to the usual allowance. `charge` is positive.
 */
export function chargeAgrees(r: ReceiptFacts, charge: number): boolean {
  const paid = r.card_charge ?? r.total;
  if (paid === null) return false;
  if (Math.abs(charge - paid) <= EPS) return true;
  if (r.tip === null || charge <= paid) return false;
  return r.tip > 0 ? Math.abs(charge - paid - r.tip) <= EPS : charge <= paid * TIP_ALLOWANCE + EPS;
}

interface TxnState {
  id: number; amount: number; category_id: number | null; categorize_confidence: number | null; categorize_source: string | null;
  merchant_id: number | null; splits: { id: number; category_id: number; amount: number; merchant_id: number | null; note: string | null }[];
}
function txnState(sqlite: Database.Database, txnId: number): TxnState | null {
  const t = sqlite.prepare('SELECT id, amount, category_id, categorize_confidence, categorize_source, merchant_id FROM transactions WHERE id = ?').get(txnId) as Omit<TxnState, 'splits'> | undefined;
  if (!t) return null;
  const splits = sqlite.prepare('SELECT id, category_id, amount, merchant_id, note FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(txnId) as TxnState['splits'];
  return { ...t, splits };
}

interface MatchRow { transaction_id: number; created_at: string; split_kind: string | null; split_json: string | null; split_declined: number; split_unsupported: number }
/** What a receipt wrote on a charge, as written (sanitized notes and saved ids included). */
/**
 * An item's identity across a reread: its whole printed name (SKU digits included, unlike the
 * store-memory key), count and price. Which part holds it is compared by these, never by a display note.
 */
const memberKeys = (items: SplitItem[]): string[] =>
  items.map((i) => `${i.description.trim().replace(/\s+/g, ' ').toLowerCase()}|${i.quantity}|${cents(i.net)}`).sort();

interface Made {
  kind: 'split' | 'category';
  /** The charge's amount when it was written; a changed amount is a hand edit. */
  amount: number;
  categoryId?: number;
  confidence?: number;
  /** The receipt_items rows the single category stands for. */
  rows?: number[];
  /** What the single category stands for, by item name and price, so a reread can find the same items under new ids. */
  keys?: string[];
  legs?: { id: number; categoryId: number; amount: number; note: string | null; rows: number[]; keys: string[] }[];
  before: { confidence: number | null; source: string | null };
  /** The Review item was opened by this split and is still its own, so Undo may close it. */
  flagged: boolean;
  /** A person edited the charge after the receipt wrote it; ownership ended even if the values were put back. */
  edited?: boolean;
}

/** True while the charge still reads exactly as the receipt wrote it. */
function untouched(t: TxnState, made: Made): boolean {
  if (made.edited || Math.abs(t.amount - made.amount) >= EPS) return false;
  if (made.kind === 'category') {
    return t.splits.length === 0 && t.category_id === made.categoryId && t.categorize_confidence === made.confidence && t.categorize_source === 'receipt';
  }
  const legs = made.legs ?? [];
  return t.category_id === null && t.splits.length === legs.length
    && t.splits.every((s, i) => s.id === legs[i].id && s.category_id === legs[i].categoryId && Math.abs(s.amount - legs[i].amount) < EPS && s.merchant_id === null && s.note === legs[i].note);
}

/** A category or split a person set: a category with no recorded confidence, any split not made by a receipt, or a recorded correction or confirmation. */
function personSet(sqlite: Database.Database, t: TxnState): boolean {
  if (t.splits.length > 0) return true;
  if (t.category_id !== null && t.categorize_confidence === null) return true;
  return !!sqlite.prepare("SELECT 1 FROM category_feedback WHERE transaction_id = ? AND kind IN ('correction', 'confirmation') LIMIT 1").get(t.id);
}

/**
 * Record that a person changed a charge a receipt split: called after every route that writes a
 * charge's category, amount or legs, so the receipt stops treating what it wrote as its own.
 */
export function receiptEdited(sqlite: Database.Database, txnId: number): void {
  const m = sqlite.prepare('SELECT receipt_id, split_json FROM receipt_matches WHERE transaction_id = ? AND split_json IS NOT NULL').get(txnId) as { receipt_id: number; split_json: string } | undefined;
  const t = m ? txnState(sqlite, txnId) : null;
  if (!m || !t || untouched(t, JSON.parse(m.split_json))) return;
  sqlite.prepare("UPDATE receipt_matches SET split_json = json_set(split_json, '$.edited', json('true')) WHERE transaction_id = ?").run(txnId);
  // Undo will never restore over a hand edit, so what it would have restored no longer holds any category or merchant.
  // A charge with a pending record keeps its saved rows: they may be the earlier split that record is still owed.
  sqlite.prepare('DELETE FROM receipt_split_before WHERE receipt_id = ? AND transaction_id = ? AND NOT EXISTS (SELECT 1 FROM receipt_split_unmatched WHERE transaction_id = ?)').run(m.receipt_id, txnId, txnId);
}

// ── Status ──────────────────────────────────────────────────────────────────────────────────────

export type SplitState =
  | 'not_matched' | 'no_items' | 'applied' | 'categorized' | 'declined' | 'handled'
  | 'differs' | 'unreconciled' | 'needs_pick' | 'ready'
  /** An older Unmatch left a split for this charge that Ledger has not settled; no receipt may write to it meanwhile. */
  | 'recovering';

export interface SplitStatus {
  state: SplitState;
  /** Items still without a category (rows to pick for). */
  pickItems: { rowId: number; description: string; amount: number }[];
  /** Every item the receipt lists, with the category it would carry and where that came from. */
  items: { rowId: number; description: string; amount: number; categoryId: number | null; source: SplitItem['categorySource'] }[];
  /** The split this receipt would make, once every item has a category (signed: negative on a refund's credit). */
  preview: { categoryId: number; amount: number; note: string }[] | null;
  /** The person-set category or split a receipt split would replace. */
  replaces: boolean;
  /** With state 'recovering': whether the next start will try to give the charge its earlier split back (false: the saved records stay as they are). */
  retry?: boolean;
}

/** A refund receipt's lines are read as positive, whichever way the receipt prints them, since its credit is what they add up to. */
function normalizedRows(sqlite: Database.Database, receiptId: number, refund: boolean): ItemRow[] {
  const rows = sqlite.prepare('SELECT id, description, quantity, amount, taxed, category_id, category_source, after_subtotal FROM receipt_items WHERE receipt_id = ? ORDER BY position').all(receiptId) as ItemRow[];
  return refund && rows.reduce((s, r) => s + r.amount, 0) < 0 ? rows.map((r) => ({ ...r, amount: -r.amount })) : rows;
}
const isRefund = (r: { is_refund: number; card_charge: number | null; total: number | null }): boolean => r.is_refund === 1 || (r.card_charge ?? r.total ?? 0) < 0;

/** The receipt as the split sees it: a refund receipt's amounts are read as positive, since its credit is what they add up to. */
function load(sqlite: Database.Database, receiptId: number) {
  const raw = sqlite.prepare('SELECT id, store_name, total, subtotal, tax, tip, card_charge, is_refund FROM receipts WHERE id = ?').get(receiptId) as (ReceiptFacts & { is_refund: number }) | undefined;
  const match = sqlite.prepare('SELECT transaction_id, created_at, split_kind, split_json, split_declined, split_unsupported FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as MatchRow | undefined;
  if (!raw || !match) return null;
  const refund = isRefund(raw);
  const abs = (n: number | null): number | null => (n === null ? null : Math.abs(n));
  const receipt: ReceiptFacts = { ...raw, total: abs(raw.total), subtotal: abs(raw.subtotal), tax: abs(raw.tax), tip: abs(raw.tip), card_charge: abs(raw.card_charge) };
  const rows = normalizedRows(sqlite, receiptId, refund);
  return { receipt, refund, match, rows, txn: txnState(sqlite, match.transaction_id) };
}
type Loaded = NonNullable<ReturnType<typeof load>>;

/** The charge must still be what the receipt says was paid, in the right direction: the tender and tip line only, not the bill. */
const tenderSupported = (l: Loaded & { txn: TxnState }): boolean => l.txn.amount !== 0 && l.refund === l.txn.amount < 0 && chargeAgrees(l.receipt, Math.abs(l.txn.amount));

/**
 * Whether the receipt accounts for its charge: the tender agrees and, when lines were read, they add up to the bill (items, fees, tax and
 * the tip paid). Categories and the write switch play no part, and a receipt with no items left is not held against the charge for that alone.
 */
function chargeExplained(sqlite: Database.Database, l: Loaded & { txn: TxnState }): boolean {
  if (!tenderSupported(l)) return false;
  const lines = readLines(sqlite, l.receipt, l.rows);
  if (!lines.items.length) return true;
  const probe = lines.items.map((i) => ({ ...i, categoryId: 0 }));
  return computeParts(Math.abs(l.txn.amount), { items: probe, couponsC: lines.couponsC, lateFeesC: lines.lateFeesC }, l.receipt, 'all') !== null;
}

/** A charge a receipt can still explain with items to split it by. A receipt with no items left explains nothing. */
const chargeSupported = (sqlite: Database.Database, l: Loaded & { txn: TxnState }): boolean =>
  chargeExplained(sqlite, l) && readLines(sqlite, l.receipt, l.rows).items.length > 0;

/** The split the loaded receipt makes on its charge, or null while an item has no category or the lines do not account for the charge. */
function plan(sqlite: Database.Database, l: Loaded & { txn: TxnState }): { parts: Parts; sign: 1 | -1 } | null {
  if (!tenderSupported(l)) return null;
  const lines = readLines(sqlite, l.receipt, l.rows);
  if (!lines.items.length || lines.items.some((i) => i.categoryId === null)) return null;
  const parts = computeParts(Math.abs(l.txn.amount), { items: lines.items as (SplitItem & { categoryId: number })[], couponsC: lines.couponsC, lateFeesC: lines.lateFeesC }, l.receipt, taxShareMode(sqlite));
  return parts && { parts, sign: l.txn.amount < 0 ? -1 : 1 };
}

export function splitStatus(sqlite: Database.Database, receiptId: number, opts: { explicit?: boolean } = {}): SplitStatus {
  const bare = (state: SplitState, extra: Partial<SplitStatus> = {}): SplitStatus => ({ state, items: [], pickItems: [], preview: null, replaces: false, ...extra });
  const l = load(sqlite, receiptId);
  if (!l || !l.txn) return bare('not_matched');
  if (recoveryPending(sqlite, l.txn.id)) return bare('recovering', { retry: recoveryRetryable(sqlite, l.txn.id) });
  const { receipt, match, rows, txn } = l;
  const made: Made | null = match.split_json ? JSON.parse(match.split_json) : null;
  if (made && untouched(txn, made)) return bare(made.kind === 'split' ? 'applied' : 'categorized');
  if (match.split_declined === 1 && !opts.explicit) return bare('declined');
  const lines = readLines(sqlite, receipt, rows);
  const items = lines.items;
  if (!items.length) return bare('no_items');
  const listed = items.map((i) => ({ rowId: i.rowId, description: i.description, amount: i.net, categoryId: i.categoryId, source: i.categorySource }));
  const handled = !!made || personSet(sqlite, txn);
  // A refund receipt splits a credit and a purchase receipt a charge; any other pairing is for a person.
  if (!tenderSupported(l as Loaded & { txn: TxnState })) {
    return bare(handled ? 'handled' : 'differs', { items: listed, replaces: handled });
  }
  const pickItems = items.filter((i) => i.categoryId === null).map((i) => ({ rowId: i.rowId, description: i.description, amount: i.net }));
  if (pickItems.length) return bare(handled ? 'handled' : 'needs_pick', { items: listed, pickItems, replaces: handled });
  const p = plan(sqlite, l as Loaded & { txn: TxnState });
  if (!p) return bare(handled ? 'handled' : 'unreconciled', { items: listed, replaces: handled });
  const preview = legsOf(p.parts, p.sign).map((s, k) => ({ categoryId: s.categoryId, amount: s.amount, note: legNote(p.parts[k].items) }));
  return bare(handled ? 'handled' : 'ready', { items: listed, preview, replaces: handled });
}

/** Whether Undo or Unmatch of this receipt will leave its charge as it is, because the charge also has a saved earlier split Ledger has not settled. */
export function leavesChargeHeld(sqlite: Database.Database, receiptId: number): boolean {
  const l = load(sqlite, receiptId);
  return !!l?.txn && !!l.match.split_json && recoveryPending(sqlite, l.txn.id);
}

/**
 * Why a matched receipt belongs under Needs you for its split, or null. A charge the receipt does not explain is reported whatever the
 * switch says and whether or not a person's own category or split is already on it; the switch only decides whether Ledger writes. With the
 * switch off, nothing else is reported.
 */
export function splitHold(sqlite: Database.Database, receiptId: number): 'split_pick' | 'split_differs' | 'split_recovering' | null {
  const l = load(sqlite, receiptId);
  if (l?.txn && recoveryPending(sqlite, l.txn.id)) return 'split_recovering';
  // A split taken back for an unsupported charge stays visible however the charge reads now (a person's own allocation may be back on it).
  if (l?.txn && l.match.split_unsupported === 1 && !chargeSupported(sqlite, l as Loaded & { txn: TxnState })) return 'split_differs';
  // Read from the receipt and charge alone, so no allocation already on the charge, missing items or the switch hides a discrepancy.
  // A receipt that states no amount has nothing to compare the charge with, so for the inbox its absence is no discrepancy; taking a split back still needs the strict check.
  if (l?.txn && (l.receipt.card_charge ?? l.receipt.total) !== null && !chargeExplained(sqlite, l as Loaded & { txn: TxnState })) return 'split_differs';
  if (!splitAutoOn(sqlite)) return null;
  // The bill balances, yet the approved tax and coupon shares leave a part Ledger cannot write: a person decides.
  const { state } = splitStatus(sqlite, receiptId);
  if (state === 'needs_pick') return 'split_pick';
  return state === 'unreconciled' ? 'split_differs' : null;
}

// ── Making and taking back ──────────────────────────────────────────────────────────────────────

export type ApplyResult =
  | { ok: true; kind: 'split' | 'category' }
  | { ok: false; reason: 'not_matched' | 'not_ready' | 'person_set' | 'recovery_pending' | 'recovery_held' };

/** A charge an older Unmatch left a split to give back: no receipt may write to it, nor delete what is saved for it, until recovery runs. */
const recoveryPending = (sqlite: Database.Database, txnId: number): boolean =>
  !!sqlite.prepare('SELECT 1 FROM receipt_split_unmatched WHERE transaction_id = ?').get(txnId);

/** Whether the next start will attempt to give that charge its earlier split back. Eligibility is only the first check. Without a verified safety copy the pass is skipped and every record stays for a later start. With one, the pass runs and consumes an eligible record whatever it finds: an untouched charge with balanced saved rows gets its earlier split back, while a charge a person edited, or whose rows do not balance, is left as it is and both its saved rows and its record are deleted. A record that is not eligible stays as it is, which no restart changes. */
export const recoveryRetryable = (sqlite: Database.Database, txnId: number): boolean =>
  !!sqlite.prepare(`SELECT 1 FROM (${RECOVERABLE_UNMATCHED}) WHERE transaction_id = ?`).get(txnId);

/** Keep what the charge reads now, so Undo split and Unmatch can put it back. */
function keepBefore(sqlite: Database.Database, receiptId: number, txn: TxnState): void {
  sqlite.prepare('DELETE FROM receipt_split_before WHERE receipt_id = ? AND transaction_id = ?').run(receiptId, txn.id);
  const add = sqlite.prepare('INSERT INTO receipt_split_before (receipt_id, transaction_id, kind, category_id, merchant_id, amount, note) VALUES (?, ?, ?, ?, ?, ?, ?)');
  if (txn.splits.length) for (const s of txn.splits) add.run(receiptId, txn.id, 'leg', s.category_id, s.merchant_id, s.amount, s.note);
  else if (txn.category_id !== null) add.run(receiptId, txn.id, 'category', txn.category_id, null, 0, null);
}

/**
 * Write the split or the single category. A charge a person set is only replaced when `replace` is true,
 * which only a person asking to use the receipt's split passes.
 */
export function applyReceiptSplit(sqlite: Database.Database, receiptId: number, opts: { replace?: boolean } = {}): ApplyResult {
  return sqlite.transaction((): ApplyResult => {
    const l = load(sqlite, receiptId);
    if (!l || !l.txn) return { ok: false, reason: 'not_matched' };
    // While an older Unmatch's saved earlier split is pending for the charge (the next start only attempts to give it back), no receipt may write to it over that saved earlier split.
    if (recoveryPending(sqlite, l.txn.id)) return { ok: false, reason: recoveryRetryable(sqlite, l.txn.id) ? 'recovery_pending' : 'recovery_held' };
    // An explicit apply is a person's ask, so it also makes a split they undid before.
    const status = splitStatus(sqlite, receiptId, { explicit: true });
    if (status.state === 'handled' && !opts.replace) return { ok: false, reason: 'person_set' };
    if (!status.preview) return { ok: false, reason: 'not_ready' };
    const { txn, match } = l;
    const p = plan(sqlite, l as Loaded & { txn: TxnState })!;
    const prior: Made | null = match.split_json ? JSON.parse(match.split_json) : null;
    // A receipt re-splitting its own earlier result keeps the state from before the first one.
    const keep = prior && untouched(txn, prior) ? prior : null;
    const before: Made['before'] = keep ? keep.before : { confidence: txn.categorize_confidence, source: txn.categorize_source };
    if (!keep) keepBefore(sqlite, receiptId, txn);
    let made!: Made;
    const wrote = asReceipt(sqlite, () => {
      if (p.parts.length === 1) {
        const confidence = trustedConfidence(1);
        sqlite.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(txn.id);
        sqlite.prepare("UPDATE transactions SET category_id = ?, categorize_confidence = ?, categorize_source = 'receipt' WHERE id = ?").run(p.parts[0].categoryId, confidence, txn.id);
        made = { kind: 'category', amount: txn.amount, categoryId: p.parts[0].categoryId, confidence, rows: p.parts[0].items.map((i) => i.rowId), keys: memberKeys(p.parts[0].items), before, flagged: false };
      } else {
        const legs = legsOf(p.parts, p.sign);
        if (validateSplits(legs, txn.amount) !== null) return false;
        sqlite.prepare("UPDATE transactions SET category_id = NULL, categorize_confidence = NULL, categorize_source = 'receipt' WHERE id = ?").run(txn.id);
        saveSplits(txn.id, legs, txn.merchant_id);
        const saved = txnState(sqlite, txn.id)!.splits;
        made = {
          kind: 'split', amount: txn.amount, before, flagged: false,
          legs: saved.map((s, k) => ({ id: s.id, categoryId: s.category_id, amount: s.amount, note: s.note, rows: p.parts[k].items.map((i) => i.rowId), keys: memberKeys(p.parts[k].items) })),
        };
      }
      return true;
    });
    if (!wrote) return { ok: false, reason: 'not_ready' };
    // Results land in Review like Amazon splits. A household member's row keeps its note and assignee (a resolved one is
    // reopened); the split's own earlier item, closed by a refresh, is reopened and stays the split's to close.
    const row = sqlite.prepare('SELECT status, reason, flagged_by, resolved_by, note FROM transaction_reviews WHERE transaction_id = ?').get(txn.id) as
      { status: string; reason: string; flagged_by: number | null; resolved_by: number | null; note: string | null } | undefined;
    // Ownership is what this match recorded when it opened the item (review_owned); a person acting on the item clears it
    // for good (receiptMatch.reviewTakenOver), through Undo, reapply and a refresh. The item's text never proves it.
    const owned = (sqlite.prepare('SELECT review_owned AS o FROM receipt_matches WHERE receipt_id = ?').get(receiptId) as { o: number }).o === 1;
    const ownRow = owned && !!row && row.reason === 'auto_low_confidence' && row.flagged_by === null && row.note === REVIEW_NOTE;
    if (!row) {
      flagReview(sqlite, { txnId: txn.id, reason: 'auto_low_confidence', assigneeId: defaultAssigneeForTxn(sqlite, txn.id), note: REVIEW_NOTE });
    } else if (row.status === 'resolved') reopenReview(sqlite, txn.id);
    made.flagged = !row || ownRow;
    sqlite.prepare('UPDATE receipt_matches SET split_kind = ?, split_json = ?, split_declined = 0, split_unsupported = 0, review_owned = ? WHERE receipt_id = ?')
      .run(made.kind, JSON.stringify(made), made.flagged ? 1 : 0, receiptId);
    return { ok: true, kind: made.kind };
  })();
}

/** The receipt's own writes to a charge run inside this, so the triggers that mark a person's edit (migrate-receipt-splits.ts) skip them. */
function asReceipt<T>(sqlite: Database.Database, write: () => T): T {
  sqlite.prepare('INSERT INTO receipt_split_writing DEFAULT VALUES').run();
  try { return write(); } finally { sqlite.prepare('DELETE FROM receipt_split_writing').run(); }
}

/** Close the Review item the split opened, if it is still exactly that: still open, never flagged or noted by a person. */
function closeOwnReview(sqlite: Database.Database, txnId: number, userId: number | null): void {
  const own = sqlite.prepare(`SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open' AND reason = 'auto_low_confidence' AND flagged_by IS NULL AND note = ?`).get(txnId, REVIEW_NOTE);
  if (own) resolveReview(sqlite, { txnId, resolvedBy: userId });
}

/** Put back the category or split the charge had before the receipt wrote its own, when the charge still reads as the receipt wrote it and the earlier legs still add up to it. */
function restoreEarlier(sqlite: Database.Database, receiptId: number | null, txn: TxnState, made: Made, userId: number | null, closeReview = true): void {
  if (!untouched(txn, made)) return;
  const id = txn.id;
  const was = sqlite.prepare('SELECT kind, category_id, merchant_id, amount, note FROM receipt_split_before WHERE receipt_id IS ? AND transaction_id = ? ORDER BY id').all(receiptId, id) as
    { kind: 'category' | 'leg'; category_id: number; merchant_id: number | null; amount: number; note: string | null }[];
  const legs = was.filter((w) => w.kind === 'leg');
  if (legs.length && Math.abs(legs.reduce((s, w) => s + w.amount, 0) - txn.amount) > 0.01) return;
  asReceipt(sqlite, () => {
    sqlite.prepare('DELETE FROM transaction_splits WHERE transaction_id = ?').run(id);
    sqlite.prepare('UPDATE transactions SET category_id = ?, categorize_confidence = ?, categorize_source = ? WHERE id = ?')
      .run(was.find((w) => w.kind === 'category')?.category_id ?? null, made.before.confidence, made.before.source, id);
    const insert = sqlite.prepare('INSERT INTO transaction_splits (transaction_id, category_id, amount, merchant_id, note) VALUES (?, ?, ?, ?, ?)');
    for (const s of legs) insert.run(id, s.category_id, s.amount, s.merchant_id, s.note);
  });
  if (made.flagged && closeReview) closeOwnReview(sqlite, id, userId);
}

/**
 * Older code unmatches without restoring, and the database keeps what it was told to forget in
 * receipt_split_unmatched (migrate-receipt-splits.ts). After an upgrade, recovery attempts to give the
 * charge what Unmatch would have: its earlier category or split back if it is eligible (RECOVERABLE_UNMATCHED)
 * and still reads as the receipt wrote it. With a verified copy, an eligible record is consumed either way: a charge a person
 * edited (or whose saved rows do not balance) is left as it is and its saved rows and record are deleted.
 * Without a verified copy the pass does not run, and a record that is not eligible stays held.
 */
export function recoverUnmatchedSplits(sqlite: Database.Database): number {
  const rows = sqlite.prepare(`${RECOVERABLE_UNMATCHED} ORDER BY u.id`).all() as { id: number; receipt_id: number | null; transaction_id: number; split_json: string }[];
  for (const r of rows) {
    sqlite.transaction(() => {
      const txn = txnState(sqlite, r.transaction_id);
      // Older code's Review edits never recorded a takeover (an assignment leaves the item looking untouched), so nothing proves the item is still the split's own: it stays open.
      if (txn) restoreEarlier(sqlite, r.receipt_id, txn, JSON.parse(r.split_json) as Made, null, false);
      sqlite.prepare('DELETE FROM receipt_split_before WHERE receipt_id IS ? AND transaction_id = ?').run(r.receipt_id, r.transaction_id);
      sqlite.prepare('DELETE FROM receipt_split_unmatched WHERE id = ?').run(r.id);
    })();
  }
  return rows.length;
}

/**
 * Take back what the receipt made, if the charge still reads as it wrote it: the earlier category or
 * split returns and the Review item the split opened closes. A charge a person has since edited stays
 * as they left it, and so does one whose earlier split no longer adds up to it. `decline` also stops
 * the split being made again by itself (the person's Undo split).
 */
export function undoReceiptSplit(sqlite: Database.Database, receiptId: number, opts: { decline?: boolean; userId?: number | null } = {}): boolean {
  return sqlite.transaction(() => {
    const l = load(sqlite, receiptId);
    if (!l || !l.txn) return false;
    const made: Made | null = l.match.split_json ? JSON.parse(l.match.split_json) : null;
    // A charge with a pending record is not rewritten, and a replacement's own record is journaled beside it before its marker goes:
    // two records are what keeps recovery from restoring one allocation over the other.
    if (made && recoveryPending(sqlite, l.txn.id)) {
      sqlite.prepare('INSERT OR IGNORE INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (?, ?, ?)').run(receiptId, l.txn.id, l.match.split_json);
    } else if (made) restoreEarlier(sqlite, receiptId, l.txn, made, opts.userId ?? null);
    // A charge with a pending record keeps its saved rows through this receipt's own Undo and Unmatch: a retryable record (recoveryRetryable) is only attempted again at the next start, which may still leave the charge as it is, and an unresolved hold keeps the charge and the rows as they are.
    sqlite.prepare('DELETE FROM receipt_split_before WHERE receipt_id = ? AND transaction_id = ? AND NOT EXISTS (SELECT 1 FROM receipt_split_unmatched WHERE transaction_id = ?)').run(receiptId, l.txn.id, l.txn.id);
    sqlite.prepare('UPDATE receipt_matches SET split_kind = NULL, split_json = NULL, split_declined = ? WHERE receipt_id = ?').run(opts.decline ? 1 : 0, receiptId);
    return !!made || !!opts.decline;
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

/** The category an item of a matched receipt carries now, remembered or typed or model-made, or null. */
export function itemCategory(sqlite: Database.Database, receiptId: number, rowId: number): number | null {
  const l = load(sqlite, receiptId);
  return l ? readLines(sqlite, l.receipt, l.rows).items.find((i) => i.rowId === rowId)?.categoryId ?? null : null;
}

/**
 * The one place an item gets its category, for reading a receipt and for splitting a matched one:
 * a person's pick stays; otherwise the store's memory; otherwise, when a model is set up (`cfg`),
 * the model with the household's past corrections. It only adds, so a failure leaves items waiting
 * for a pick. Returns false, saving no model answer, when `valid` says the receipt moved on while the
 * model was thinking.
 */
export async function resolveItemCategories(sqlite: Database.Database, receiptId: number, cfg: Vision | null, valid: () => boolean = () => true): Promise<boolean> {
  const head = sqlite.prepare('SELECT store_name, total, card_charge, is_refund FROM receipts WHERE id = ?').get(receiptId) as { store_name: string | null; total: number | null; card_charge: number | null; is_refund: number } | undefined;
  if (!head) return true;
  const rows = normalizedRows(sqlite, receiptId, isRefund(head)).filter((r) => r.amount > 0 && !FEE_LINE_RE.test(r.description)).map((r) => ({ ...r, store_name: head.store_name }));
  const remember = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'remembered' WHERE id = ?");
  const open: typeof rows = [];
  for (const row of rows) {
    if (row.category_source === 'typed') continue;
    const mem = remembered(sqlite, row.store_name, row.description);
    if (mem !== null) {
      if (row.category_id !== mem || row.category_source !== 'remembered') remember.run(mem, row.id);
    } else if (row.category_id === null) open.push(row);
  }
  if (!cfg || !open.length) return true;
  const merchantId = (sqlite.prepare('SELECT t.merchant_id FROM receipt_matches m JOIN transactions t ON t.id = m.transaction_id WHERE m.receipt_id = ?').get(receiptId) as { merchant_id: number | null } | undefined)?.merchant_id;
  const examples = fewShotExamples(sqlite, merchantId ? [merchantId] : []);
  const picks = await categorizeItems(sqlite, cfg, open[0].store_name, open.map((r) => ({ key: r.id, description: r.description, amount: r.amount })), examples);
  if (!valid()) return false;
  const set = sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'ai' WHERE id = ? AND category_id IS NULL");
  for (const [rowId, categoryId] of picks) set.run(categoryId, rowId);
  return true;
}

/** Everything a split depends on: which charge the receipt is matched to, and the lines and totals it reads. A change in any of these ends work begun earlier. */
function stampOf(sqlite: Database.Database, receiptId: number): string | null {
  const l = load(sqlite, receiptId);
  if (!l) return null;
  return JSON.stringify([l.match.transaction_id, l.match.created_at, l.txn?.amount, l.receipt, l.rows.map((r) => [r.id, r.description, r.quantity, r.amount, r.taxed])]);
}

async function splitOnce(sqlite: Database.Database, receiptId: number): Promise<void> {
  if (!splitAutoOn(sqlite)) return;
  const stamp = stampOf(sqlite, receiptId);
  if (stamp === null) return;
  const current = (): boolean => splitAutoOn(sqlite) && stampOf(sqlite, receiptId) === stamp;
  if (splitStatus(sqlite, receiptId).state === 'needs_pick') {
    if (!(await resolveItemCategories(sqlite, receiptId, await verifiedVision(sqlite), current))) return;
  }
  if (current() && splitStatus(sqlite, receiptId).state === 'ready') applyReceiptSplit(sqlite, receiptId);
}

const running = new Set<number>();
const queued = new Set<number>();

/**
 * The automatic step for one matched receipt: categorize the items, then split if everything is
 * settled. Does nothing when Split by item automatically is off, when a person undid the split, or
 * when a person's own category or split is on the charge. Work begun for an earlier match, earlier
 * lines or before the switch went off saves nothing; a change that arrives while a run is waiting
 * for the model queues one more run. Never throws.
 */
export async function autoSplitReceipt(sqlite: Database.Database, receiptId: number): Promise<void> {
  if (running.has(receiptId)) { queued.add(receiptId); return; }
  running.add(receiptId);
  try {
    do {
      queued.delete(receiptId);
      await splitOnce(sqlite, receiptId);
    } while (queued.has(receiptId));
  } catch (err) {
    console.error(`[receipts] splitting receipt ${receiptId} failed:`, err instanceof Error ? err.message : err);
  } finally {
    running.delete(receiptId);
    queued.delete(receiptId);
  }
}

/**
 * The step for a receipt that was just matched, read again or corrected: its split follows its items. A
 * split the receipt made earlier and nobody has touched is taken back first when the items no longer
 * give the same split, so the new one starts from the charge's original state.
 */
export function autoSplitSoon(sqlite: Database.Database, receiptId: number): void {
  const auto = splitAutoOn(sqlite);
  const l = load(sqlite, receiptId);
  if (!l) return;
  if (l.match.split_json && l.txn) {
    const made: Made = JSON.parse(l.match.split_json);
    if (untouched(l.txn, made)) {
      const p = plan(sqlite, l as Loaded & { txn: TxnState });
      // Parts are matched by category and their full item membership (name and price), never by position or display note.
      const nowParts = p ? p.parts.map((part) => ({ categoryId: part.categoryId, keys: memberKeys(part.items), part })) : [];
      const same = (a: { categoryId: number; keys: string[] }, b: { categoryId: number; keys?: string[] }): boolean => a.categoryId === b.categoryId && JSON.stringify(a.keys) === JSON.stringify(b.keys ?? []);
      const was = made.kind === 'split' ? made.legs! : [{ categoryId: made.categoryId!, keys: made.keys }];
      const sameAllocation = !!p && nowParts.length === was.length
        && (made.kind !== 'split' || legsOf(p.parts, p.sign).every((g) => made.legs!.some((o) => o.categoryId === g.categoryId && Math.abs(o.amount - g.amount) < EPS)))
        && nowParts.every((n) => was.some((o) => same(n, o)));
      if (sameAllocation) {
        // A reread or corrected line list gives the same allocation new row ids; keep learning pointed at them, switch on or off.
        if (made.kind === 'category') made.rows = nowParts[0].part.items.map((i) => i.rowId);
        else for (const n of nowParts) made.legs!.find((o) => same(n, o))!.rows = n.part.items.map((i) => i.rowId);
        sqlite.prepare('UPDATE receipt_matches SET split_json = ? WHERE receipt_id = ?').run(JSON.stringify(made), receiptId);
        return;
      }
      // With the switch off nobody re-splits by themselves, but a split the receipt no longer supports is still taken back.
      // Parts whose items cannot be verified are left as they are, with links that no longer point at any item.
      const supported = chargeSupported(sqlite, l as Loaded & { txn: TxnState });
      if (!auto && supported) return;
      if (!supported) sqlite.prepare('UPDATE receipt_matches SET split_unsupported = 1 WHERE receipt_id = ?').run(receiptId);
      undoReceiptSplit(sqlite, receiptId);
    }
  }
  if (!auto) return;
  void autoSplitReceipt(sqlite, receiptId);
}

/** Every matched receipt still waiting for its split, for when the switch is turned on or the model becomes available. */
export function sweepReceiptSplits(sqlite: Database.Database): void {
  const ids = sqlite.prepare('SELECT receipt_id FROM receipt_matches WHERE split_kind IS NULL AND split_declined = 0').all() as { receipt_id: number }[];
  for (const { receipt_id } of ids) autoSplitSoon(sqlite, receipt_id);
}

// ── Learning from a person's correction ─────────────────────────────────────────────────────────

/**
 * A person set the category of a part a receipt made (`splitId` names the leg; null is the whole
 * charge, which speaks for every item): the receipt rows that part was written from are remembered
 * for the store under the new category and carry it, whatever the part's note now says. `was` is the
 * category the part or charge carried just before the edit, so a part given the category it already had
 * teaches nothing, and changing back teaches the change back. Never throws.
 */
export function learnFromCorrection(sqlite: Database.Database, txnId: number, edits: { splitId: number | null; categoryId: number; was: number | null }[]): void {
  try {
    const m = sqlite.prepare('SELECT receipt_id, split_json FROM receipt_matches WHERE transaction_id = ? AND split_json IS NOT NULL').get(txnId) as { receipt_id: number; split_json: string } | undefined;
    if (!m) return;
    const made: Made = JSON.parse(m.split_json);
    const parts = made.kind === 'category'
      ? [{ id: null as number | null, categoryId: made.categoryId!, rows: made.rows ?? [] }]
      : (made.legs ?? []).map((g) => ({ id: g.id as number | null, categoryId: g.categoryId, rows: g.rows }));
    const store = (sqlite.prepare('SELECT store_name FROM receipts WHERE id = ?').get(m.receipt_id) as { store_name: string | null } | undefined)?.store_name ?? null;
    const row = sqlite.prepare('SELECT id, description FROM receipt_items WHERE id = ? AND receipt_id = ?');
    sqlite.transaction(() => {
      for (const edit of edits) {
        for (const part of parts.filter((p) => edit.splitId === null || p.id === edit.splitId)) {
          const live = edit.splitId === null && part.id !== null
            ? (sqlite.prepare('SELECT category_id AS c FROM transaction_splits WHERE id = ?').get(part.id) as { c: number } | undefined)?.c ?? null
            : edit.was;
          if (live === edit.categoryId) continue;
          for (const rowId of part.rows) {
            const r = row.get(rowId, m.receipt_id) as { id: number; description: string } | undefined;
            if (!r) continue;
            sqlite.prepare("UPDATE receipt_items SET category_id = ?, category_source = 'typed' WHERE id = ?").run(edit.categoryId, r.id);
            rememberItem(sqlite, store, r.description, edit.categoryId);
          }
        }
      }
    })();
  } catch (err) {
    console.error(`[receipts] learning from correction on transaction ${txnId} failed:`, err instanceof Error ? err.message : err);
  }
}
