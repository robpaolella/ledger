import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { allocateCents, computeParts, chargeAgrees, readLines, type ItemRow, type ReceiptFacts, type SplitItem } from '../src/services/receiptSplitMath.js';
import { itemKey, rememberItem, remembered, storeKey } from '../src/services/receiptItemMemory.js';
import { GROCERIES, KIDS, SUPPLIES, fixture, receipt, splitOf, sum, type Line } from './helpers/receiptSplitFixture.js';

// Intent (LEDG-41 receipt-splits, "split a matched charge by its receipt's items"): tax is shared over
// the taxed items, a tip over all of them, and the parts equal the charge to the cent. The worked
// examples are the plan card's. Nothing here saves a split; it checks the arithmetic and item memory.

let db: Database.Database;
beforeEach(() => { db = fixture(); });

// The three receipts of the plan card: deodorant (supplies), milk and cheese (groceries), a toy.
const targetLines = (taxed: boolean): Line[] => [
  { d: 'DOVE DEO STICK', amount: 5.0, taxed: taxed ? true : null, category: SUPPLIES },
  { d: 'MILK CHEESE', amount: 7.0, taxed: taxed ? false : null, category: GROCERIES },
  { d: 'LEGO SET', amount: 12.0, taxed: taxed ? true : null, category: KIDS },
];

describe('worked-examples: how the charge is shared', () => {
  it('shares $2.00 tax over $5.00 and $15.00 as 5.50 and 16.50 of 22.00', () => {
    const r = receipt(db, { total: 22, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    expect(splitOf(db, r, 22)).toEqual([[SUPPLIES, 5.5], [GROCERIES, 16.5]]);
  });

  it('shares tax only over the lines marked taxed: 5.50, 7.00 and 13.20 of 25.70', () => {
    const r = receipt(db, { total: 25.7, tax: 1.7, lines: targetLines(true) });
    expect(splitOf(db, r, 25.7)).toEqual([[SUPPLIES, 5.5], [GROCERIES, 7], [KIDS, 13.2]]);
  });

  it('shares tax over every item when the receipt marks none, or when asked to always: 5.35, 7.50 and 12.85', () => {
    const unmarked = receipt(db, { total: 25.7, tax: 1.7, lines: targetLines(false) });
    expect(splitOf(db, unmarked, 25.7)).toEqual([[SUPPLIES, 5.35], [GROCERIES, 7.5], [KIDS, 12.85]]);
    const marked = receipt(db, { total: 25.7, tax: 1.7, lines: targetLines(true) });
    expect(splitOf(db, marked, 25.7, 'all')).toEqual([[SUPPLIES, 5.35], [GROCERIES, 7.5], [KIDS, 12.85]]);
  });

  it('gives leftover cents to the largest part (the first of equals) so the parts always equal the charge', () => {
    const items = [1, 2, 3].map((n): SplitItem & { categoryId: number } => ({ rowId: n, description: `ITEM ${n}`, quantity: 1, net: 3.33, taxed: null, categoryId: n, categorySource: 'typed' }));
    const out = computeParts(10, { items, couponsC: 0 }, { total: 10, subtotal: null, tax: 0.01, tip: null }, 'taxed')!;
    expect(out.map((p) => p.amount)).toEqual([3.34, 3.33, 3.33]);
    expect(sum(out.map((p) => p.amount))).toBe(10);
  });

  it('gives the leftover cent to the largest category part, not to the largest single item', () => {
    const r = receipt(db, { total: 7.01, tax: 0.01, lines: [{ d: 'APPLES', amount: 2, category: GROCERIES }, { d: 'BREAD', amount: 2, category: GROCERIES }, { d: 'PUZZLE', amount: 3, category: KIDS }] });
    expect(splitOf(db, r, 7.01)).toEqual([[GROCERIES, 4.01], [KIDS, 3]]);
  });

  it('shares a tip line over all items, taxed or not', () => {
    const r = receipt(db, { store: 'Sample Cafe', total: 20, tax: 0, tip: 4, lines: [{ d: 'COFFEE', amount: 5, category: GROCERIES, taxed: false }, { d: 'PASTRIES', amount: 15, category: KIDS, taxed: true }] });
    expect(splitOf(db, r, 24)).toEqual([[GROCERIES, 6], [KIDS, 18]]);
  });

  it('infers a tip from a charge above the total when the receipt has a blank tip line, over all items and not only the taxed ones', () => {
    const r = receipt(db, { store: 'Sample Cafe', total: 21, subtotal: 20, tax: 1, tip: 0, lines: [{ d: 'COFFEE', amount: 5, category: GROCERIES, taxed: false }, { d: 'PASTRIES', amount: 15, category: KIDS, taxed: true }] });
    expect(splitOf(db, r, 25)).toEqual([[GROCERIES, 6], [KIDS, 19]]);
  });

  it('does not split when the items read cannot explain the charge: $17 of items under a $24 printed subtotal is no fee', () => {
    const r = receipt(db, { total: 25.7, subtotal: 24, tax: 1.7, lines: [{ d: 'DOVE DEO STICK', amount: 5, category: SUPPLIES }, { d: 'MILK CHEESE', amount: 7, category: GROCERIES }, { d: 'LEGO SET', amount: 5, category: KIDS }] });
    expect(splitOf(db, r, 25.7)).toBeNull();
  });

  it('does not split a $22 charge against a receipt whose card payment was $12, or a charge $1 above its total plus the printed tip', () => {
    const lines: Line[] = [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }];
    const paidPart = receipt(db, { total: 22, subtotal: 20, tax: 2, cardCharge: 12, lines });
    expect(splitOf(db, paidPart, 22)).toBeNull();
    expect(chargeAgrees({ id: 1, store_name: null, total: 22, subtotal: 20, tax: 2, tip: null, card_charge: 12 }, 22)).toBe(false);
    const tipped = receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 3, lines });
    expect(splitOf(db, tipped, 26)).toBeNull();
    expect(chargeAgrees({ id: 2, store_name: null, total: 22, subtotal: 20, tax: 2, tip: 3, card_charge: null }, 26)).toBe(false);
    expect(chargeAgrees({ id: 2, store_name: null, total: 22, subtotal: 20, tax: 2, tip: 3, card_charge: null }, 25)).toBe(true);
  });
});

describe('partial card payment', () => {
  // $5 taxed and $15 untaxed items, $2 tax on the taxed one: a $22 bill of 7.00 and 15.00 by category, part of it paid by another tender.
  const mixed = (cardCharge: number): number => receipt(db, {
    total: 22, subtotal: 20, tax: 2, cardCharge,
    lines: [{ d: 'DEODORANT', amount: 5, taxed: true, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, taxed: false, category: GROCERIES }],
  });

  it('spreads a $12 card payment over the whole $22 bill as 3.82 and 8.18, not against the taxed item alone', () => {
    const out = splitOf(db, mixed(12), 12)!;
    expect(out).toEqual([[SUPPLIES, 3.82], [GROCERIES, 8.18]]);
    expect(sum(out.map(([, a]) => a))).toBe(12);
  });

  it('spreads a $20 card payment as 6.36 and 13.64', () => {
    const out = splitOf(db, mixed(20), 20)!;
    expect(out).toEqual([[SUPPLIES, 6.36], [GROCERIES, 13.64]]);
    expect(sum(out.map(([, a]) => a))).toBe(20);
  });

  it('spreads a $21.99 card payment, one cent short of the bill, as 7.00 and 14.99', () => {
    const out = splitOf(db, mixed(21.99), 21.99)!;
    expect(out).toEqual([[SUPPLIES, 7], [GROCERIES, 14.99]]);
    expect(sum(out.map(([, a]) => a))).toBe(21.99);
  });

  it('treats a one-cent shortfall with no card payment printed as rounding, shared like tax over the taxed item', () => {
    const r = receipt(db, { total: 22, subtotal: 20, tax: 2, lines: [{ d: 'DEODORANT', amount: 5, taxed: true, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, taxed: false, category: GROCERIES }] });
    expect(splitOf(db, r, 21.99)).toEqual([[SUPPLIES, 6.99], [GROCERIES, 15]]);
  });

  it('allocates the full $22 when the card payment equals the total, and refuses a charge two cents short of it', () => {
    expect(splitOf(db, mixed(22), 22)).toEqual([[SUPPLIES, 7], [GROCERIES, 15]]);
    expect(splitOf(db, mixed(22), 21.98)).toBeNull();
  });

  it('still refuses a charge that is neither the card payment nor the total', () => {
    expect(splitOf(db, mixed(12), 14)).toBeNull();
    expect(splitOf(db, mixed(12), 22)).toBeNull();
  });
});

describe('tender-matrix: gap, total presence and tip form on one $22 bill', () => {
  // Reviewer reproductions: no total with a $21.99 card payment, and a $12 card payment with a $4 printed tip added to the charge.
  type Tender = { total: number | null; card: number | null; tip?: number | null; charge: number };
  const lines: Line[] = [{ d: 'DEODORANT', amount: 5, taxed: true, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, taxed: false, category: GROCERIES }];
  const split = (t: Tender): [number, number][] | null =>
    splitOf(db, receipt(db, { total: t.total, subtotal: 20, tax: 2, tip: t.tip ?? null, cardCharge: t.card, lines }), t.charge);

  it.each<[string, Tender, [number, number][] | null]>([
    // printed total, by the size of the gap between the card payment and the bill
    ['total, paid in full', { total: 22, card: 22, charge: 22 }, [[SUPPLIES, 7], [GROCERIES, 15]]],
    ['total, card one cent short', { total: 22, card: 21.99, charge: 21.99 }, [[SUPPLIES, 7], [GROCERIES, 14.99]]],
    ['total, card two cents short', { total: 22, card: 21.98, charge: 21.98 }, [[SUPPLIES, 6.99], [GROCERIES, 14.99]]],
    ['total, card far short', { total: 22, card: 12, charge: 12 }, [[SUPPLIES, 3.82], [GROCERIES, 8.18]]],
    ['total, no card printed, one cent short is rounding', { total: 22, card: null, charge: 21.99 }, [[SUPPLIES, 6.99], [GROCERIES, 15]]],
    ['total, no card printed, two cents short', { total: 22, card: null, charge: 21.98 }, null],
    ['total, card far short, charge not the card payment', { total: 22, card: 12, charge: 14 }, null],
    ['total, card far short, charge the whole bill', { total: 22, card: 12, charge: 22 }, null],
    // no printed total: the lines are the bill
    ['no total, paid in full', { total: null, card: 22, charge: 22 }, [[SUPPLIES, 7], [GROCERIES, 15]]],
    ['no total, card one cent short', { total: null, card: 21.99, charge: 21.99 }, [[SUPPLIES, 7], [GROCERIES, 14.99]]],
    ['no total, card two cents short', { total: null, card: 21.98, charge: 21.98 }, [[SUPPLIES, 6.99], [GROCERIES, 14.99]]],
    ['no total, card far short', { total: null, card: 12, charge: 12 }, [[SUPPLIES, 3.82], [GROCERIES, 8.18]]],
    ['no total, no card printed, one cent short is rounding', { total: null, card: null, charge: 21.99 }, [[SUPPLIES, 6.99], [GROCERIES, 15]]],
    ['no total, no card printed, two cents short', { total: null, card: null, charge: 21.98 }, [[SUPPLIES, 6.99], [GROCERIES, 14.99]]],
    ['no total, charge above the lines', { total: null, card: 23, charge: 23 }, null],
    ['no total, printed tip added to a part payment', { total: null, card: 12, tip: 4, charge: 16 }, [[SUPPLIES, 4.82], [GROCERIES, 11.18]]],
    ['no total, tip added that differs from the printed tip', { total: null, card: 12, tip: 3, charge: 16 }, null],
    ['no total, tip added with no tip line on the receipt', { total: null, card: 12, charge: 15 }, null],
    // a tip added to the charge is shared over all items and never scaled with the card payment
    ['total, printed tip added to a full payment', { total: 22, card: null, tip: 4, charge: 26 }, [[SUPPLIES, 8], [GROCERIES, 18]]],
    ['total, printed tip added to a part payment', { total: 22, card: 12, tip: 4, charge: 16 }, [[SUPPLIES, 4.82], [GROCERIES, 11.18]]],
    ['total, blank tip line added to a part payment', { total: 22, card: 12, tip: 0, charge: 15 }, [[SUPPLIES, 4.57], [GROCERIES, 10.43]]],
    ['total, blank tip line added to a card payment one cent short', { total: 22, card: 21.99, tip: 0, charge: 24.99 }, [[SUPPLIES, 7.75], [GROCERIES, 17.24]]],
    ['total, tip added that differs from the printed tip', { total: 22, card: 12, tip: 3, charge: 16 }, null],
    ['total, tip added with no tip line on the receipt', { total: 22, card: 12, charge: 15 }, null],
  ])('%s', (_name, t, expected) => {
    const out = split(t);
    expect(out).toEqual(expected);
    if (out) expect(sum(out.map(([, a]) => a))).toBe(t.charge);
  });
});

describe('added-tip oracle: cents-level check of the split, with and without a total', () => {
  // An independent oracle in whole cents (no floats): the bill's categories are 700 (supplies: the taxed $5 and its $2 tax) and 1500
  // (groceries); a part payment is spread over them in proportion, a tip added to the charge over the items 500 and 1500; each pool
  // rounds half up per category and the leftover cents go to the larger category.
  const share = (poolC: number, weights: number[]): number[] => {
    const sumW = weights.reduce((a, b) => a + b, 0);
    const out = weights.map((w) => Math.floor((2 * poolC * w + sumW) / (2 * sumW)));
    out[weights.indexOf(Math.max(...weights))] += poolC - out.reduce((a, b) => a + b, 0);
    return out;
  };
  const oracle = (paidC: number, tipC: number): [number, number][] => {
    const bill = paidC < 2200 ? share(paidC, [700, 1500]) : [700, 1500];
    const tip = share(tipC, [500, 1500]);
    return [[SUPPLIES, (bill[0] + tip[0]) / 100], [GROCERIES, (bill[1] + tip[1]) / 100]];
  };
  const lines: Line[] = [{ d: 'DEODORANT', amount: 5, taxed: true, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, taxed: false, category: GROCERIES }];
  const cases: [number | null, number, number, boolean][] = [];
  for (const total of [22, null]) for (const paid of [22, 21.99, 21.98, 12.02, 12]) for (const tipC of [0, 1, 2, 400]) for (const written of [false, true]) {
    if (written && tipC === 0) continue;
    cases.push([total, paid, tipC, written]);
  }

  it.each(cases)('total %s, card %s, tip %s cents, tip line written: %s', (total, paid, tipC, written) => {
    const r = receipt(db, { total, subtotal: 20, tax: 2, tip: written ? tipC / 100 : 0, cardCharge: paid, lines });
    const charge = Math.round(paid * 100 + tipC) / 100;
    expect(splitOf(db, r, charge)).toEqual(oracle(Math.round(paid * 100), tipC));
  });

  it('refuses a charge that contradicts the printed card payment, with or without a total (no total, $22 card payment, $20 charge)', () => {
    expect(splitOf(db, receipt(db, { total: null, subtotal: 20, tax: 2, cardCharge: 22, lines }), 20)).toBeNull();
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, cardCharge: 22, lines }), 20)).toBeNull();
  });

  it('refuses a 5 cent excess when the receipt has no tip line, and a 50 cent excess over a written 1 cent tip', () => {
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, tip: null, cardCharge: 12, lines }), 12.05)).toBeNull();
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 0.01, cardCharge: 12, lines }), 12.5)).toBeNull();
  });
});

describe('one-cent tips with no card payment printed', () => {
  const lines: Line[] = [{ d: 'DEODORANT', amount: 5, taxed: true, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, taxed: false, category: GROCERIES }];

  it('reads a written one-cent tip that makes up the total\'s gap as inside the total: $22.01, shared over all items', () => {
    const r = receipt(db, { total: 22.01, subtotal: 20, tax: 2, tip: 0.01, lines });
    expect(splitOf(db, r, 22.01)).toEqual([[SUPPLIES, 7], [GROCERIES, 15.01]]);
  });

  it('reads a written two-cent and a written $4 tip inside the total the same way', () => {
    expect(splitOf(db, receipt(db, { total: 22.02, subtotal: 20, tax: 2, tip: 0.02, lines }), 22.02)).toEqual([[SUPPLIES, 7.01], [GROCERIES, 15.01]]);
    expect(splitOf(db, receipt(db, { total: 26, subtotal: 20, tax: 2, tip: 4, lines }), 26)).toEqual([[SUPPLIES, 8], [GROCERIES, 18]]);
  });

  it('keeps a one-cent excess over the total with a blank tip line and no card payment printed as rounding, shared like tax', () => {
    const r = receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 0, lines });
    expect(splitOf(db, r, 22.01)).toEqual([[SUPPLIES, 7.01], [GROCERIES, 15]]);
  });

  it('takes a one-cent excess as a tip when a card payment is printed, or a written tip says so, and two cents with a blank line as a tip shared over all items', () => {
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 0, cardCharge: 22, lines }), 22.01)).toEqual([[SUPPLIES, 7], [GROCERIES, 15.01]]);
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 0.01, lines }), 22.01)).toEqual([[SUPPLIES, 7], [GROCERIES, 15.01]]);
    expect(splitOf(db, receipt(db, { total: 22, subtotal: 20, tax: 2, tip: 0, lines }), 22.02)).toEqual([[SUPPLIES, 7.01], [GROCERIES, 15.01]]);
  });
});

describe('exact half cents: receipt-local integer allocation, half up, leftover to the largest category then the lowest id', () => {
  // References that divide with remainders instead of scaling a float: q = floor(pool*w/sum), and a share rounds up when twice the
  // remainder reaches the sum. `halfUp` is the approved rule (leftover to the largest weight, the lowest key on a tie);
  // `valid` says whether it left every share nonnegative and within a cent of its exact proportion.
  const halfUp = (pool: number, w: number[], keys: number[]): number[] => {
    const sum = w.reduce((a, b) => a + b, 0);
    const out = w.map((x) => { const q = Math.floor((pool * x) / sum); return 2 * (pool * x - q * sum) >= sum ? q + 1 : q; });
    const order = w.map((x, k) => k).sort((a, b) => w[b] - w[a] || keys[a] - keys[b]);
    out[order[0]] += pool - out.reduce((a, b) => a + b, 0);
    return out;
  };
  const valid = (pool: number, w: number[], out: number[]): boolean => {
    const sum = w.reduce((a, b) => a + b, 0);
    return out.every((o, k) => (pool < 0 || o >= 0) && Math.abs(o * sum - pool * w[k]) < sum);
  };
  const weightSets = [[1500, 1500], [700, 1500], [500, 1500], [1850, 1850], [105, 165], [1550, 310], [1000, 1000, 1000], [333, 333, 334], [500, 500, 500, 500], [5, 5, 240], [105, 165, 5], [105, 165, 10, 10, 10]];

  it('keeps the approved half-up, leftover-to-largest result for every pool of 0 to 300 cents wherever that result is valid', () => {
    let kept = 0;
    for (const w of weightSets) {
      const keys = w.map((x, k) => k + 1);
      for (let pool = 0; pool <= 300; pool++) {
        const out = allocateCents(pool, w, keys);
        const approved = halfUp(pool, w, keys);
        if (valid(pool, w, approved)) { expect(out).toEqual(approved); kept++; }
      }
    }
    expect(kept).toBeGreaterThan(3000);
  });

  it('always sums to the pool and stays nonnegative and within a cent of the exact proportion, including where the approved result is not', () => {
    for (const w of weightSets) {
      const keys = w.map((x, k) => k + 1);
      for (let pool = -3; pool <= 300; pool++) {
        const out = allocateCents(pool, w, keys);
        expect(out.reduce((a, b) => a + b, 0)).toBe(pool);
        expect(valid(pool, w, out)).toBe(true);
      }
    }
  });

  it('spreads 2 cents over four equal categories as 1, 1, 0, 0, not -1, 1, 1, 1, and 25 cents over 5, 5 and 240 as 1, 0, 24', () => {
    expect(allocateCents(2, [500, 500, 500, 500], [1, 2, 3, 4])).toEqual([1, 1, 0, 0]);
    expect(allocateCents(25, [5, 5, 240], [1, 2, 3])).toEqual([1, 0, 24]);
  });

  it('rounds the exact half cent up and puts the cent it overshoots on the lowest id of two equal categories: 3 cents over $15 and $15', () => {
    expect(allocateCents(3, [1500, 1500], [1, 2])).toEqual([1, 2]);
    expect(allocateCents(3, [1500, 1500], [2, 1])).toEqual([2, 1]);
  });

  const two: Line[] = [{ d: 'A', amount: 15, taxed: true, category: SUPPLIES }, { d: 'B', amount: 15, taxed: true, category: GROCERIES }];

  it('splits a 3 cent tax over two equal taxed categories as 1 and 2 cents, not 2 and 1 (the reproduced float case)', () => {
    expect(splitOf(db, receipt(db, { total: 30.03, subtotal: 30, tax: 0.03, lines: two }), 30.03)).toEqual([[SUPPLIES, 15.01], [GROCERIES, 15.02]]);
  });

  it('splits a 3 cent added tip over two equal categories the same way', () => {
    expect(splitOf(db, receipt(db, { total: 30, subtotal: 30, tax: 0, tip: 0, cardCharge: 30, lines: two }), 30.03)).toEqual([[SUPPLIES, 15.01], [GROCERIES, 15.02]]);
  });

  it('splits the reproduced $1.05 and $1.65 taxed items with 9 cents of tax, total $2.79, as 1.09 and 1.70 with or without a card payment', () => {
    const items: Line[] = [{ d: 'A', amount: 1.05, taxed: true, category: SUPPLIES }, { d: 'B', amount: 1.65, taxed: true, category: GROCERIES }];
    for (const card of [null, 2.79]) for (const total of [2.79, null]) {
      expect(splitOf(db, receipt(db, { total, subtotal: 2.7, tax: 0.09, cardCharge: card, lines: items }), 2.79)).toEqual([[SUPPLIES, 1.09], [GROCERIES, 1.7]]);
    }
  });

  it('splits 2 cents of tax over four $0.05 taxed categories as 0.06, 0.06, 0.05, 0.05, not 0.04, 0.06, 0.06, 0.06', () => {
    const four = [1, 2, 3, 4].map((n): SplitItem & { categoryId: number } => ({ rowId: n, description: `ITEM ${n}`, quantity: 1, net: 0.05, taxed: true, categoryId: n, categorySource: 'typed' }));
    const out = computeParts(0.22, { items: four, couponsC: 0, lateFeesC: 0 }, { total: 0.22, subtotal: 0.2, tax: 0.02, tip: null }, 'taxed')!;
    expect(out.map((p) => p.amount)).toEqual([0.06, 0.06, 0.05, 0.05]);
    expect(sum(out.map((p) => p.amount))).toBe(0.22);
  });

  it('splits 25 cents of tax over $0.05, $0.05 and $2.40 taxed categories as 0.06, 0.05 and 2.64, keeping each part within a cent of its proportion', () => {
    const three = [0.05, 0.05, 2.4].map((net, k): SplitItem & { categoryId: number } => ({ rowId: k, description: `ITEM ${k}`, quantity: 1, net, taxed: true, categoryId: k + 1, categorySource: 'typed' }));
    const out = computeParts(2.75, { items: three, couponsC: 0, lateFeesC: 0 }, { total: 2.75, subtotal: 2.5, tax: 0.25, tip: null }, 'taxed')!;
    expect(out.map((p) => p.amount)).toEqual([0.06, 0.05, 2.64]);
  });

  it('splits a $20.01 part payment of a $30 bill over two equal categories as 10.00 and 10.01', () => {
    expect(splitOf(db, receipt(db, { total: 30, subtotal: 30, tax: 0, cardCharge: 20.01, lines: two }), 20.01)).toEqual([[SUPPLIES, 10], [GROCERIES, 10.01]]);
  });
});

describe('discounts-and-fees', () => {
  it('keeps an item\'s own discount with that item and shares a whole-receipt coupon and a fee like tax', () => {
    // 10.00 supplies less its 2.00 discount; 10.00 groceries; a 3.00 whole-receipt coupon; tax 1.60; a 1.00 bag fee.
    // The pool 1.60 + 1.00 - 3.00 = -0.40 goes over the nets 8 and 10 as -0.18 and -0.22.
    const r = receipt(db, {
      total: 17.6, subtotal: 16, tax: 1.6,
      lines: [
        { d: 'SHAMPOO', amount: 10, category: SUPPLIES }, { d: 'SHAMPOO COUPON', amount: -2 },
        { d: 'CEREAL', amount: 10, category: GROCERIES }, { d: 'BAG FEE', amount: 1 }, { d: 'ORDER COUPON', amount: -3 },
      ],
    });
    const out = splitOf(db, r, 17.6)!;
    expect(out).toEqual([[SUPPLIES, 7.82], [GROCERIES, 9.78]]);
    expect(sum(out.map(([, a]) => a))).toBe(17.6);
  });

  it('counts a fee printed below the subtotal as a fee, not as an item', () => {
    const rows: ItemRow[] = [
      { id: 1, description: 'CEREAL', quantity: 1, amount: 10, taxed: null, category_id: GROCERIES, category_source: 'typed', after_subtotal: 0 },
      { id: 2, description: 'SERVICE FEE', quantity: 1, amount: 2, taxed: null, category_id: null, category_source: null, after_subtotal: 1 },
    ];
    const facts: ReceiptFacts = { id: 1, store_name: 'Target', total: 12, subtotal: 10, tax: null, tip: null, card_charge: null };
    const lines = readLines(db, facts, rows);
    expect(lines).toMatchObject({ couponsC: 200, lateFeesC: 200 });
    expect(lines.items.map((i) => i.description)).toEqual(['CEREAL']);
    expect(computeParts(12, { items: lines.items.map((i) => ({ ...i, categoryId: GROCERIES })), couponsC: lines.couponsC, lateFeesC: lines.lateFeesC }, facts, 'taxed')!.map((p) => p.amount)).toEqual([12]);
  });

  it('shares a discount that takes its item to nothing like a whole-receipt coupon', () => {
    const rows: ItemRow[] = [
      { id: 1, description: 'TRIAL SAMPLE', quantity: 1, amount: 3, taxed: null, category_id: KIDS, category_source: 'typed', after_subtotal: 0 },
      { id: 2, description: 'FREE ITEM DISCOUNT', quantity: 1, amount: -3, taxed: null, category_id: null, category_source: null, after_subtotal: 0 },
      { id: 3, description: 'CEREAL', quantity: 1, amount: 10, taxed: null, category_id: GROCERIES, category_source: 'typed', after_subtotal: 0 },
    ];
    const lines = readLines(db, { id: 1, store_name: 'Target', total: 10, subtotal: 10, tax: null, tip: null, card_charge: null }, rows);
    expect(lines.items.map((i) => i.description)).toEqual(['CEREAL']);
    expect(lines.couponsC).toBe(0);
  });
});

describe('refund-receipt', () => {
  it('splits a credit by a refund receipt that prints its lines with negative prices', () => {
    const r = receipt(db, { total: -22, tax: -2, lines: [{ d: 'DEODORANT', amount: -5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: -15, category: GROCERIES }] });
    expect(splitOf(db, r, -22)).toEqual([[SUPPLIES, -5.5], [GROCERIES, -16.5]]);
  });

  it('splits a credit by a refund receipt with negative parts that lower the same categories', () => {
    const r = receipt(db, { total: 22, tax: 2, refund: true, lines: [{ d: 'DEODORANT', amount: 5, category: SUPPLIES }, { d: 'GROCERIES BAG', amount: 15, category: GROCERIES }] });
    expect(splitOf(db, r, -22)).toEqual([[SUPPLIES, -5.5], [GROCERIES, -16.5]]);
  });
});

describe('item memory', () => {
  it('reads "DOVE DEO STICK 00123456" and "Dove Deo Stick" as one item at one store', () => {
    expect(itemKey('DOVE DEO STICK 00123456')).toBe('dove deo stick');
    expect(itemKey('Dove Deo Stick')).toBe('dove deo stick');
    expect(storeKey('TARGET #2845')).toBe(storeKey('Target'));
  });

  it('takes a remembered category over the one the reader gave, except when a person typed it', () => {
    rememberItem(db, 'Target', 'DOVE DEO STICK 00123456', SUPPLIES);
    expect(remembered(db, 'Target', 'Dove Deo Stick')).toBe(SUPPLIES);
    expect(remembered(db, 'Sample Cafe', 'Dove Deo Stick')).toBeNull();
    const r = receipt(db, { total: 5, lines: [{ d: 'DOVE DEO STICK', amount: 5, category: GROCERIES, source: 'ai' }] });
    expect(splitOf(db, r, 5)).toEqual([[SUPPLIES, 5]]);
    const typed = receipt(db, { total: 5, lines: [{ d: 'DOVE DEO STICK', amount: 5, category: GROCERIES, source: 'typed' }] });
    expect(splitOf(db, typed, 5)).toEqual([[GROCERIES, 5]]);
  });

  it('keeps the latest category when an item is remembered again, and forgets it with its category', () => {
    rememberItem(db, 'Target', 'LEGO SET', KIDS);
    rememberItem(db, 'Target', 'LEGO SET', GROCERIES);
    expect(remembered(db, 'Target', 'LEGO SET')).toBe(GROCERIES);
    db.prepare('DELETE FROM categories WHERE id = ?').run(GROCERIES);
    expect(remembered(db, 'Target', 'LEGO SET')).toBeNull();
  });
});
