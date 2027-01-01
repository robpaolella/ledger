import type Database from 'better-sqlite3';
import { allocateAmounts } from './amazonItems.js';
import { remembered } from './receiptItemMemory.js';

/**
 * The arithmetic of splitting a charge by its receipt's items. It reads receipt rows and item memory
 * and writes nothing, so a split can be worked out, shown and checked before anything is saved.
 *
 * An item's own discount stays with the item; tax, whole-receipt coupons and fees are shared over the
 * taxed items (or all items), and a tip over all items, with cent leftovers going to the largest
 * category part so the parts equal the charge. A refund receipt splits the matching credit the same way.
 */

export type TaxShare = 'taxed' | 'all';

/** A receipt's charge may exceed its total by this much when the receipt has a tip line (same allowance as matching). */
const TIP_ALLOWANCE = 1.3;
const EPS = 0.005;
/** A negative line with one of these words discounts the whole receipt, not the item above it. */
const WHOLE_RECEIPT_RE = /\b(?:order|basket|cart|entire|whole|transaction|receipt|member|loyalty|rewards?|store\s+coupon|manufacturer|total)\b/i;
/** A fee line: a whole-receipt charge that belongs to no item, whether printed in the item list or below the subtotal. */
export const FEE_LINE_RE = /\b(?:fees?|surcharges?|service\s+charge)\b/i;

export interface ReceiptFacts {
  id: number; store_name: string | null; total: number | null; subtotal: number | null; tax: number | null; tip: number | null;
  card_charge: number | null;
}
export interface ItemRow {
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
  let partial = false;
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
    if (paidC < totalC) {
      partial = true;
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
  // A card payment for part of the bill, which the receipt states (its card payment is below the total, even by one cent), or one the
  // lines show against a verified subtotal. Any other gap of a cent is rounding, and the pool below absorbs it. The whole bill is
  // allocated first, then the payment is spread over those category totals, so the other tender is never charged to one category.
  if (!partial && restC < -1) partial = true;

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
  const shared = spread(taxC + couponsC + (partial ? 0 : restC), sharers);
  const tipped = spread(tipC, items);

  const buckets = new Map<number, { amountC: number; items: SplitItem[] }>();
  for (const i of items) {
    const b = buckets.get(i.categoryId) ?? { amountC: 0, items: [] };
    b.amountC += cents(i.net);
    b.items.push(i);
    buckets.set(i.categoryId, b);
  }
  const whole = [...buckets].map(([categoryId, b]) => ({
    categoryId, amountC: b.amountC + (shared.get(categoryId) ?? 0) + (tipped.get(categoryId) ?? 0), items: b.items,
  }));
  const paid = partial ? allocateAmounts(chargeC / 100, whole.map((w) => w.amountC / 100)).map(cents) : whole.map((w) => w.amountC);
  const parts = whole.map((w, k) => ({ categoryId: w.categoryId, amount: paid[k] / 100, items: w.items }));
  // The pools are exact, so the parts always sum to the charge; refuse anything else.
  if (parts.some((p) => p.amount <= 0) || parts.reduce((s, p) => s + cents(p.amount), 0) !== chargeC) return null;
  return parts;
}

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
