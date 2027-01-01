import type Database from 'better-sqlite3';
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
 * Shares `poolC` cents in proportion to `weightsC`, in whole-cent integer arithmetic: each share rounds half up, and the cents
 * that leaves over or short go to the largest weight, the lowest key on a tie. Floats are avoided because an exact half cent
 * (for example 3 cents over two equal weights) can land just under .5 and round down. Receipt-local on purpose: the shared
 * Amazon allocator rounds through floats and is left as it is.
 * When many shares sit on a half cent, that residual can push the largest share a cent or more away from its exact proportion, even below zero
 * (2 cents over four equal weights, or 25 cents over 5, 5 and 240). Only then the shares are redone by largest remainder:
 * each rounds down and the cents left go one apiece to the biggest remainders, the larger weight and then the lowest key on a tie.
 */
export function allocateCents(poolC: number, weightsC: number[], keys: number[]): number[] {
  const sumW = weightsC.reduce((a, b) => a + b, 0);
  if (sumW <= 0) return weightsC.map(() => 0);
  const out = weightsC.map((w) => Math.floor((2 * poolC * w + sumW) / (2 * sumW)));
  const order = weightsC.map((_, k) => k).sort((a, b) => weightsC[b] - weightsC[a] || keys[a] - keys[b]);
  const big = order[0];
  const left = poolC - out.reduce((a, b) => a + b, 0);
  const bigC = out[big] + left;
  if (Math.abs(bigC * sumW - poolC * weightsC[big]) < sumW) {
    out[big] = bigC;
    return out;
  }
  const floors = weightsC.map((w) => Math.floor((poolC * w) / sumW));
  const remainder = weightsC.map((w, k) => poolC * w - floors[k] * sumW);
  const next = order.slice().sort((a, b) => remainder[b] - remainder[a]);
  for (let n = poolC - floors.reduce((a, b) => a + b, 0), k = 0; n > 0; n--, k++) floors[next[k]] += 1;
  return floors;
}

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
 * Returns null when the lines cannot account for it. The bill is reconciled first, with or without a printed total: the
 * items, fees, discounts and tax, plus the tip when the receipt says so, and an unexplained remainder is never a fee.
 * The charge must then be the bill's card payment (the receipt's own card payment when it prints one, else the bill) to
 * the cent, plus a tip added on top that the receipt has a line for.
 * A card payment the receipt prints below the bill, even by one cent, is a part payment: the whole bill is allocated
 * to categories first and the payment is spread over those totals in proportion. Without a printed card payment, a
 * cent of difference is rounding and is shared like tax. An added tip is never part of the bill: it is shared over all
 * items after the payment is spread.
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
  const explicitPaidC = receipt.card_charge === null || receipt.card_charge === undefined ? null : cents(receipt.card_charge);
  // What a charge above the payment is: the tip the receipt has a line for (a written one must match the excess), or else nothing to
  // share and, within a cent, rounding. A blank tip line takes any excess of two cents or more; a single cent counts as a tip only
  // when the receipt prints a card payment, which says the bill itself was paid to the cent.
  const addsTip = (extraC: number): boolean =>
    receipt.tip !== null && extraC > 0 && (printedTipC > 0 ? Math.abs(extraC - printedTipC) <= 1 : extraC >= (explicitPaidC !== null ? 1 : 2));
  // The tip inside the bill, the tip the charge adds to it, and the card payment for part of the bill (null: the whole bill).
  let billTipC = 0;
  let addedTipC = 0;
  let partialC: number | null = null;
  if (receipt.total === null) {
    // Without a total there is no bill to reconcile beyond the lines: items, fees, discounts, tax and the printed tip. A charge above
    // them has no explanation to share; a card payment below them is the part of the bill paid by card, and the subtotal must then agree.
    // A charge that adds the receipt's tip line to the card payment is that tip on top of the payment, not the printed tip inside the bill.
    const paidC = explicitPaidC ?? chargeC;
    if (explicitPaidC !== null && addsTip(chargeC - paidC)) addedTipC = chargeC - paidC;
    else billTipC = printedTipC;
    const billC = itemsC + couponsC + taxC + billTipC;
    const billPaidC = chargeC - addedTipC;
    if (billPaidC - billC > 1) return null;
    if (explicitPaidC !== null ? paidC < billC : chargeC < billC - 1) {
      const subC = receipt.subtotal === null ? null : cents(receipt.subtotal);
      if (subC === null || (Math.abs(subC - itemsC) > 1 && Math.abs(subC - itemsC - couponsC + lateFeesC) > 1)) return null;
      partialC = billPaidC;
    }
    // The charge must be the printed card payment, plus the tip added above, whatever the reconstructed bill comes to.
    if (explicitPaidC !== null && Math.abs(billPaidC - paidC) > 1) return null;
  } else {
    // The bill first: the total holds the items, fees, discounts and tax, plus the tip when the receipt says so. Money
    // beyond that is unexplained (never a fee), unless the receipt prints no tax and the gap is that tax.
    const totalC = cents(receipt.total);
    const gapC = totalC - itemsC - couponsC - taxC;
    // A tip line inside the total is the gap itself; a cent of tolerance applies only to a real gap, so a one-cent tip line on a bill
    // with no gap is a tip added to the charge, not one inside the total.
    if (printedTipC > 0 && (gapC === printedTipC || (Math.abs(gapC) > 1 && Math.abs(gapC - printedTipC) <= 1))) billTipC = printedTipC;
    else if (Math.abs(gapC) > 1) {
      // An unprinted tax is inferred only with evidence the merchandise is all there: a printed subtotal that equals the items,
      // fees and discounts it counts (a fee printed below it is not counted), and no printed tip whose share of the gap is unknowable.
      const subC = receipt.subtotal === null ? null : cents(receipt.subtotal);
      const linesAgree = subC !== null && Math.abs(subC - itemsC - (couponsC - lateFeesC)) <= 1;
      if (receipt.tax !== null || gapC < 0 || !linesAgree || printedTipC > 0) return null;
      taxC += gapC;
    }
    // A card payment below the total is a part payment, by any amount; the charge is that payment, plus a tip added on top.
    const payC = explicitPaidC !== null && explicitPaidC < totalC ? explicitPaidC : totalC;
    if (payC < totalC) partialC = payC;
    const extraC = chargeC - payC;
    if (billTipC > 0) {
      if (Math.abs(extraC) > 1) return null;
    } else if (addsTip(extraC)) addedTipC = extraC;
    else if (Math.abs(extraC) > 1) return null;
    if (partialC !== null) partialC = chargeC - addedTipC;
  }
  const tipC = billTipC + addedTipC;
  // A rounding cent on a charge that is not a part payment joins the shared pool; a part payment is scaled as a whole below.
  const restC = partialC === null ? chargeC - itemsC - couponsC - taxC - tipC : 0;

  const marked = items.some((i) => i.taxed === true);
  const sharers = mode === 'taxed' && marked ? items.filter((i) => i.taxed === true) : items;
  const spread = (poolC: number, over: typeof items): Map<number, number> => {
    const base = new Map<number, number>();
    for (const i of over) base.set(i.categoryId, (base.get(i.categoryId) ?? 0) + cents(i.net));
    // In category order, so the cent a pool leaves goes to the same category whichever way the lines are listed.
    const cats = [...base.keys()].sort((a, b) => a - b);
    const shares = allocateCents(poolC, cats.map((c) => base.get(c)!), cats);
    return new Map(cats.map((c, k) => [c, shares[k]]));
  };
  const shared = spread(taxC + couponsC + restC, sharers);
  const billTipped = spread(billTipC, items);
  const added = spread(addedTipC, items);

  const buckets = new Map<number, { amountC: number; items: SplitItem[] }>();
  for (const i of items) {
    const b = buckets.get(i.categoryId) ?? { amountC: 0, items: [] };
    b.amountC += cents(i.net);
    b.items.push(i);
    buckets.set(i.categoryId, b);
  }
  const whole = [...buckets].map(([categoryId, b]) => ({
    categoryId, amountC: b.amountC + (shared.get(categoryId) ?? 0) + (billTipped.get(categoryId) ?? 0), items: b.items,
  }));
  const billShare = partialC === null ? whole.map((w) => w.amountC) : allocateCents(partialC, whole.map((w) => w.amountC), whole.map((w) => w.categoryId));
  const parts = whole.map((w, k) => ({ categoryId: w.categoryId, amount: (billShare[k] + (added.get(w.categoryId) ?? 0)) / 100, items: w.items }));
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
