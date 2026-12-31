// Pure figures behind the Reports "Where your money went" card: per-period totals, the
// "Saved in X of N" line, the Breakdown bar's pieces for a range or one period, mini-bar
// series, chart scale and label ink. No React, no DOM, so each can be tested alone.

export interface PeriodTotals { income: number; expenses: number; unc: number; net: number }

/** Income and expenses (uncategorized included on its own side) for each period. */
export function periodTotals(incomeGroups: number[][], expenseGroups: number[][], uncIn: number[], uncOut: number[], n: number): PeriodTotals[] {
  return Array.from({ length: n }, (_, i) => {
    const income = incomeGroups.reduce((s, g) => s + (g[i] ?? 0), 0) + (uncIn[i] ?? 0);
    const unc = uncOut[i] ?? 0;
    const expenses = expenseGroups.reduce((s, g) => s + (g[i] ?? 0), 0) + unc;
    return { income, expenses, unc, net: Math.round((income - expenses) * 100) / 100 };
  });
}

export interface SavedSummary { saved: number; count: number; best: number | null; worst: number | null }

/** Periods with net at zero or above count as saved. Worst is set only when some period lost money. */
export function savedSummary(periods: PeriodTotals[]): SavedSummary {
  if (periods.length === 0) return { saved: 0, count: 0, best: null, worst: null };
  let best = 0, worst = 0, saved = 0;
  periods.forEach((p, i) => {
    if (p.net >= 0) saved++;
    if (p.net > periods[best].net) best = i;
    if (p.net < periods[worst].net) worst = i;
  });
  return { saved, count: periods.length, best, worst: periods[worst].net < 0 ? worst : null };
}

export interface PieceInput { key: string; name: string; amount: number; drill?: string | null }
export interface Piece { kind: 'saved' | 'item' | 'other' | 'unc'; key: string; name: string; amount: number; pct: number; drill: string | null }

/**
 * The Breakdown bar's pieces: where the period's income went. Saved first (only when the
 * rounded net is above $0), then the largest `top` items, Other, and Uncategorized.
 * Shares are of income when something was saved, otherwise of spending, so they never pass 100%.
 * `items` is the expense groups (or a drilled group's sub-categories, with income = null).
 */
export function flowPieces(opts: { income: number; net: number; items: PieceInput[]; unc: number; top: number; drilled: boolean }): { pieces: Piece[]; denom: number } {
  const { income, net, unc, top, drilled } = opts;
  const items = opts.items.filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount);
  const itemsTotal = items.reduce((s, x) => s + x.amount, 0);
  if (drilled) {
    return { denom: itemsTotal, pieces: items.map((x) => ({ kind: 'item', key: x.key, name: x.name, amount: x.amount, pct: x.amount / itemsTotal, drill: null })) };
  }
  const saved = Math.round(net) > 0 ? net : 0;
  const expenses = itemsTotal + Math.max(0, unc);
  const denom = saved > 0 ? income : expenses;
  if (!(denom > 0) || !(expenses > 0)) return { pieces: [], denom: 0 };
  const pieces: Piece[] = [];
  if (saved > 0) pieces.push({ kind: 'saved', key: 'saved', name: 'Saved', amount: saved, pct: saved / denom, drill: null });
  items.slice(0, top).forEach((x) => pieces.push({ kind: 'item', key: x.key, name: x.name, amount: x.amount, pct: x.amount / denom, drill: x.drill ?? null }));
  const other = items.slice(top).reduce((s, x) => s + x.amount, 0);
  if (other > 0) pieces.push({ kind: 'other', key: 'other', name: 'Other', amount: other, pct: other / denom, drill: null });
  if (unc > 0) pieces.push({ kind: 'unc', key: 'unc', name: 'Uncategorized', amount: unc, pct: unc / denom, drill: null });
  return { pieces, denom };
}

/** One mini-bar value per period for the four top cards; savings rate is capped at ±100%. */
export function miniSeries(periods: PeriodTotals[]) {
  return {
    income: periods.map((p) => p.income),
    expenses: periods.map((p) => p.expenses),
    net: periods.map((p) => p.net),
    savingsRate: periods.map((p) => (p.income > 0 ? Math.max(-1, Math.min(1, p.net / p.income)) : p.net < 0 ? -1 : 0)),
  };
}

/** Largest "round" half-axis value (1, 2, 4, 6, 8 or 10 × 10^k) that holds `max`, so ticks at half of it are round too. */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  for (const m of [1, 2, 4, 6, 8, 10]) if (m * pow >= max) return m * pow;
  return 10 * pow;
}

// ── Label ink ──
const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 0;
  const h = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
export const INK_DARK = '#0b1220';
export const INK_LIGHT = '#ffffff';
/** Near-black or white, whichever reads better on the piece's colour. */
export function inkOn(bg: string): string {
  return contrast(INK_DARK, bg) >= contrast(INK_LIGHT, bg) ? INK_DARK : INK_LIGHT;
}

// ── Bar labels ──
/** Compact "$29k" / "$9.9k" amounts for in-bar labels. */
export const shortAmount = (v: number): string => {
  const a = Math.abs(v);
  if (a >= 1_000_000) return `$${Number((a / 1_000_000).toFixed(a < 10_000_000 ? 1 : 0))}M`;
  if (a >= 1000) return `$${Number((a / 1000).toFixed(a < 10_000 ? 1 : 0))}k`;
  return `$${Math.round(a)}`;
};
export const pctText = (pct: number): string => `${Math.round(pct * 100)}%`;

/** What a bar piece can say in `width` px: name and "36% · $29k", only the percentage, or nothing. */
export function labelFor(width: number, name: string, pct: number, amount: number, measure: (text: string, bold: boolean) => number): { name: string; detail: string } | { name: null; detail: string } | null {
  const pad = 16; // the piece's own 8px padding on each side
  const detail = `${pctText(pct)} · ${shortAmount(amount)}`;
  if (measure(name, true) + pad <= width && measure(detail, false) + pad <= width) return { name, detail };
  const p = pctText(pct);
  if (measure(p, true) + pad <= width) return { name: null, detail: p };
  return null;
}
