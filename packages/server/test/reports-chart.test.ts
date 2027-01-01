import { describe, expect, it } from 'vitest';
import { contrast, flowPieces, inkOn, labelFor, miniSeries, niceMax, periodTotals, savedSummary, shortAmount } from '../../client/src/lib/reportsChart';

// Reports bar charts (issue #470): the figures behind "Where your money went".

// Q1 of a made-up household: three months, two income groups, three expense groups, some uncategorized.
const incomeGroups = [[4000, 4000, 4000], [500, 0, 250]];
const expenseGroups = [[1800, 2100, 2500], [1200, 1200, 1200], [300, 900, 400]];
const uncIn = [0, 0, 100];
const uncOut = [50, 0, 600];

describe('periodTotals', () => {
  const p = periodTotals(incomeGroups, expenseGroups, uncIn, uncOut, 3);
  it('adds every income group and uncategorized money in to income', () => {
    expect(p.map((x) => x.income)).toEqual([4500, 4000, 4350]);
  });
  it('adds every expense group and uncategorized money out to expenses', () => {
    expect(p.map((x) => x.expenses)).toEqual([3350, 4200, 4700]);
    expect(p.map((x) => x.unc)).toEqual([50, 0, 600]);
  });
  it('makes net income minus expenses, to the cent', () => {
    expect(p.map((x) => x.net)).toEqual([1150, -200, -350]);
    expect(periodTotals([[0.1]], [[0.3]], [0], [0], 1)[0].net).toBe(-0.2);
  });
});

describe('savedSummary', () => {
  it('counts periods at zero or above, names best and worst', () => {
    const s = savedSummary(periodTotals(incomeGroups, expenseGroups, uncIn, uncOut, 3));
    expect(s).toEqual({ saved: 1, count: 3, best: 0, worst: 2 });
  });
  it('counts a break-even period as saved and has no worst when nothing lost money', () => {
    const s = savedSummary([{ income: 10, expenses: 10, unc: 0, net: 0 }, { income: 10, expenses: 4, unc: 0, net: 6 }]);
    expect(s).toEqual({ saved: 2, count: 2, best: 1, worst: null });
  });
  it('is empty for no periods', () => {
    expect(savedSummary([])).toEqual({ saved: 0, count: 0, best: null, worst: null });
  });
});

describe('flowPieces', () => {
  const items = [
    ['Daily Living', 29000], ['Household', 22000], ['Entertainment', 5000], ['Auto', 4000], ['Health', 3000], ['Pets', 2000], ['Gifts', 900], ['Travel', 600],
  ].map(([name, amount]) => ({ key: name as string, name: name as string, amount: amount as number, drill: name as string }));

  it('shows Saved first, the 6 largest groups, Other and Uncategorized, as shares of income', () => {
    const { pieces, denom } = flowPieces({ income: 77014, net: 9913, items, unc: 601, top: 6, drilled: false });
    expect(denom).toBe(77014);
    expect(pieces.map((p) => p.name)).toEqual(['Saved', 'Daily Living', 'Household', 'Entertainment', 'Auto', 'Health', 'Pets', 'Other', 'Uncategorized']);
    expect(pieces.find((p) => p.kind === 'other')!.amount).toBe(1500);
    expect(pieces.reduce((s, p) => s + p.pct, 0)).toBeCloseTo(1, 10);
  });
  it('shows spending shares when nothing was saved', () => {
    const { pieces, denom } = flowPieces({ income: 1000, net: -200, items: items.slice(0, 2), unc: 0, top: 6, drilled: false });
    expect(denom).toBe(51000);
    expect(pieces.map((p) => p.kind)).toEqual(['item', 'item']);
  });
  it('has nothing to show without spending', () => {
    expect(flowPieces({ income: 500, net: 500, items: [], unc: 0, top: 6, drilled: false }).pieces).toEqual([]);
  });
  it('splits a drilled group into its sub-categories by their own total', () => {
    const subs = [{ key: 'a', name: 'A', amount: 30 }, { key: 'b', name: 'B', amount: 10 }];
    const { pieces } = flowPieces({ income: 0, net: 0, items: subs, unc: 0, top: 6, drilled: true });
    expect(pieces.map((p) => p.pct)).toEqual([0.75, 0.25]);
  });
});

describe('miniSeries', () => {
  it('caps savings rate at ±100% so a tiny-income period cannot dwarf the rest', () => {
    const m = miniSeries([{ income: 10, expenses: 500, unc: 0, net: -490 }, { income: 1000, expenses: 750, unc: 0, net: 250 }, { income: 0, expenses: 0, unc: 0, net: 0 }]);
    expect(m.savingsRate).toEqual([-1, 0.25, 0]);
    expect(m.net).toEqual([-490, 250, 0]);
  });
});

describe('niceMax', () => {
  it('rounds up so the half-way tick is round', () => {
    expect(niceMax(7800)).toBe(8000);
    expect(niceMax(9100)).toBe(10000);
    expect(niceMax(2300)).toBe(4000);
    expect(niceMax(0)).toBe(1);
  });
});

describe('bar label ink', () => {
  // Ledger's group colours in light and dark (index.css --c-* tokens); the Saved piece and the surfaces are not here.
  const light = ['#0d9488', '#16a34a', '#2563eb', '#4f46e5', '#7c3aed', '#c026d3', '#e11d48', '#ea580c', '#d97706', '#5f6b7a'];
  const dark = ['#2dd4bf', '#4ade80', '#60a5fa', '#818cf8', '#a78bfa', '#e879f9', '#fb7185', '#fb923c', '#fbbf24', '#939caa'];
  it('reaches 4.5:1 on every group colour in both themes', () => {
    for (const bg of [...light, ...dark]) expect(contrast(inkOn(bg), bg), bg).toBeGreaterThanOrEqual(4.5);
  });
  it('picks white on a dark piece and near-black on a light one', () => {
    expect(inkOn('#2563eb')).toBe('#ffffff');
    expect(inkOn('#4ade80')).toBe('#0b1220');
  });
});

describe('labelFor', () => {
  const measure = (t: string) => t.length * 6;
  it('shows name and share with amount in a wide piece', () => {
    expect(labelFor(200, 'Daily Living', 0.36, 29000, measure)).toEqual({ name: 'Daily Living', detail: '36% · $29k' });
  });
  it('falls back to the percentage, then to nothing', () => {
    expect(labelFor(40, 'Entertainment', 0.07, 5700, measure)).toEqual({ name: null, detail: '7%' });
    expect(labelFor(20, 'Auto', 0.04, 3200, measure)).toBeNull();
  });
});

describe('shortAmount', () => {
  it('uses one decimal under $10k and none above', () => {
    expect([9913, 29000, 640, 1250000].map(shortAmount)).toEqual(['$9.9k', '$29k', '$640', '$1.3M']);
  });
});
