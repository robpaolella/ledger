import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { formatMoney } from '@ledger/shared';
import { thinLabelIndices } from '../../lib/chartLabels';
import { niceMax } from '../../lib/reportsChart';

export interface ChartPart { name: string; color: string; amount: number }
export interface ChartColumn {
  label: string;
  title: string;
  income: number;
  expenses: number;
  /** Uncategorized spending, already inside `expenses`. */
  unc: number;
  net: number;
  /** Drilled charts: the group's sub-categories for the tooltip. */
  parts?: ChartPart[];
}

interface Props {
  columns: ChartColumn[];
  /** 'both': income above the $0 line, expenses below. Drilled groups hang from a top line (expense) or rise from a bottom line (income). */
  mode: 'both' | 'expense' | 'income';
  /** Name of the drilled group, for the tooltip. */
  groupName?: string;
  selected: number | null;
  onSelect: (i: number) => void;
  /** A group pointed at in the bar: its amount per column, painted next to the zero line. */
  highlight?: { color: string; values: number[] } | null;
  isMobile: boolean;
  hint: string;
}

const dollars = (v: number) => formatMoney(v, { kind: 'balance', precision: 'whole', showZero: true }).text;
const axis = (v: number) => formatMoney(v, { kind: 'balance', precision: 'axis' }).text;
const signed = (v: number) => `${v < 0 ? '−' : '+'}${dollars(Math.abs(v))}`;

const TIP_W = 204;
const RADIUS = 4;
const UNC_GAP = 2;

/** A bar from the zero line, with only its far end rounded (square when `round` is false). `dir` is 1 when the bar grows downward. */
function barPath(x: number, w: number, zero: number, len: number, dir: 1 | -1, round = true): string {
  if (len <= 0) return '';
  const r = round ? Math.min(RADIUS, len, w / 2) : 0;
  const far = zero + dir * len;
  const x2 = x + w;
  return `M${x},${zero}V${far - dir * r}Q${x},${far} ${x + r},${far}H${x2 - r}Q${x2},${far} ${x2},${far - dir * r}V${zero}Z`;
}

export default function IncomeExpenseChart({ columns, mode, groupName, selected, onSelect, highlight, isMobile, hint }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hitRefs = useRef<(SVGRectElement | null)[]>([]);
  const uid = useId().replace(/:/g, '');
  const [w, setW] = useState(0);
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((e) => setW(Math.round(e[0]?.contentRect.width ?? 0)));
    ro.observe(el);
    setW(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);

  // A tap outside the chart closes a tooltip a touch left open.
  useEffect(() => {
    if (active == null) return;
    const away = (e: PointerEvent) => { if (e.pointerType !== 'mouse' && !wrapRef.current?.contains(e.target as Node)) setActive(null); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [active]);

  const n = columns.length;
  const H = isMobile ? 240 : 290;
  const padL = isMobile ? 38 : 46, padR = 6, padT = 6, padB = 28;
  const plotW = Math.max(0, w - padL - padR);
  const plotH = H - padT - padB;
  const labelRoom = isMobile ? 4 : 16; // desktop prints each total past the bar's end

  const valueOf = (c: ChartColumn) => (mode === 'income' ? c.income : mode === 'expense' ? c.expenses : 0);
  const peak = mode === 'both' ? Math.max(0, ...columns.map((c) => Math.max(c.income, c.expenses))) : Math.max(0, ...columns.map(valueOf));
  const M = niceMax(peak);
  const zeroY = mode === 'both' ? padT + plotH / 2 : mode === 'expense' ? padT + 2 : padT + plotH - 2;
  const span = mode === 'both' ? plotH / 2 - labelRoom : plotH - 2 - labelRoom;
  const k = span / M;
  const ticks = mode === 'both' ? [-M, -M / 2, 0, M / 2, M] : [0, M / 2, M];
  const tickY = (t: number) => (mode === 'income' ? zeroY - t * k : mode === 'expense' ? zeroY + t * k : zeroY - t * k);

  const slot = n > 0 ? plotW / n : 0;
  const barW = Math.max(4, Math.min(56, slot * 0.62));
  const xOf = (i: number) => padL + slot * i + (slot - barW) / 2;
  const showTotals = !isMobile && barW >= 40;
  const labelIdx = new Set(thinLabelIndices(n, Math.max(1, Math.floor(plotW / (isMobile ? 56 : 52)))));

  const keyNav = (e: React.KeyboardEvent, i: number) => {
    const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : null;
    if (to != null) { e.preventDefault(); hitRefs.current[Math.max(0, Math.min(n - 1, to))]?.focus(); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(i); }
  };

  const col = active != null ? columns[active] : null;
  const tipLeft = active != null ? Math.max(4, Math.min(w - TIP_W - 4, padL + slot * (active + 0.5) - TIP_W / 2)) : 0;
  const dim = (i: number) => (active != null && active !== i ? 0.4 : 1);

  const bars = columns.map((c, i) => {
    const x = xOf(i);
    const out: React.ReactNode[] = [];
    const op = dim(i);
    if (mode !== 'expense' && c.income > 0) {
      out.push(<path key="in" d={barPath(x, barW, zeroY, c.income * k, -1)} fill="var(--positive)" opacity={op} />);
      if (showTotals) out.push(<text key="in-t" x={x + barW / 2} y={zeroY - c.income * k - 5} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--text-2)" opacity={op} className="tabular-nums">{axis(c.income)}</text>);
    }
    if (mode !== 'income' && c.expenses > 0) {
      const cat = Math.max(0, c.expenses - c.unc);
      const catLen = cat * k, uncLen = Math.max(0, c.unc) * k;
      const faded = highlight ? 0.3 : 1;
      const clip = `${uid}c${i}`;
      if (catLen > 0) {
        out.push(<path key="cat" d={barPath(x, barW, zeroY, catLen, 1, uncLen === 0)} fill="var(--negative)" opacity={op * faded} />);
        if (highlight && (highlight.values[i] ?? 0) > 0) {
          const hv = Math.min(highlight.values[i], cat) * k;
          out.push(
            <g key="hl" opacity={op}>
              <clipPath id={clip}><path d={barPath(x, barW, zeroY, catLen, 1)} /></clipPath>
              <rect x={x} y={zeroY} width={barW} height={hv} fill={highlight.color} clipPath={`url(#${clip})`} />
            </g>,
          );
        }
      }
      if (uncLen > 0) {
        const top = zeroY + catLen + (catLen > 0 ? UNC_GAP : 0);
        out.push(<path key="unc" d={barPath(x, barW, top, uncLen, 1)} fill={`url(#${uid}h)`} opacity={op * faded} />);
      }
      if (showTotals) out.push(<text key="ex-t" x={x + barW / 2} y={zeroY + catLen + uncLen + (uncLen > 0 && catLen > 0 ? UNC_GAP : 0) + 15} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="var(--text-2)" opacity={op} className="tabular-nums">{axis(c.expenses)}</text>);
    }
    return <g key={i}>{out}</g>;
  });

  const rows: { key: string; label: string; value: string; color?: string; hatch?: boolean; bold?: boolean; sub?: boolean; tone?: string }[] = [];
  if (col) {
    if (mode === 'both') {
      rows.push({ key: 'in', label: 'Income', value: dollars(col.income), color: 'var(--positive)' });
      rows.push({ key: 'ex', label: 'Expenses', value: dollars(col.expenses), color: 'var(--negative)' });
      if (col.unc !== 0) rows.push({ key: 'unc', label: 'Includes uncategorized', value: dollars(col.unc), hatch: true, sub: true });
      rows.push({ key: 'net', label: 'Net', value: signed(col.net), bold: true, tone: col.net >= 0 ? 'var(--positive)' : 'var(--negative)' });
    } else {
      rows.push({ key: 'tot', label: groupName ?? 'Total', value: dollars(valueOf(col)), bold: true, color: mode === 'income' ? 'var(--positive)' : 'var(--negative)' });
      (col.parts ?? []).filter((p) => p.amount !== 0).sort((a, b) => b.amount - a.amount).forEach((p, i) => rows.push({ key: `p${i}`, label: p.name, value: dollars(p.amount), color: p.color }));
    }
  }

  return (
    <div>
      <div ref={wrapRef} className="relative" style={{ height: H }} onPointerLeave={(e) => { if (e.pointerType === 'mouse') setActive(null); }}>
        {w > 0 && (
          <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} className="block select-none" role="group" aria-label="Income and expenses by period">
            <defs>
              <pattern id={`${uid}h`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="7" height="7" fill="color-mix(in srgb, var(--text-3) 30%, var(--surface))" />
                <rect width="3" height="7" fill="var(--text-3)" />
              </pattern>
            </defs>
            {ticks.map((t) => {
              const y = tickY(t);
              const isZero = t === 0;
              return (
                <g key={t}>
                  <line x1={padL} x2={w - padR} y1={y} y2={y} stroke={isZero ? 'var(--text-2)' : 'var(--line)'} strokeWidth={isZero ? 1.5 : 1} />
                  <text x={padL - 8} y={y + 4} textAnchor="end" fontSize={isMobile ? 11 : 12} fontWeight="600" fill="var(--text-2)" className="tabular-nums">{isZero ? '$0' : axis(Math.abs(t))}</text>
                </g>
              );
            })}
            {columns.map((c, i) => {
              const band = i === selected || i === active;
              return band ? <rect key={`b${i}`} x={padL + slot * i + 1} y={padT} width={Math.max(0, slot - 2)} height={plotH} rx="6" fill="var(--surface-2)" /> : null;
            })}
            {bars}
            {columns.map((c, i) => (labelIdx.has(i) ? (
              <text key={`l${i}`} x={padL + slot * (i + 0.5)} y={H - 8} textAnchor="middle" fontSize={isMobile ? 11 : 12.5} fontWeight={i === selected ? 800 : 600} fill={i === selected ? 'var(--text)' : 'var(--text-2)'}>{c.label}</text>
            ) : null))}
            {columns.map((c, i) => (
              <rect
                key={`h${i}`}
                ref={(el) => { hitRefs.current[i] = el; }}
                x={padL + slot * i} y={0} width={slot} height={H - padB + 6}
                fill="transparent" className="cursor-pointer outline-none focus-visible:[stroke:var(--ring)] focus-visible:[stroke-width:2]"
                role="button" tabIndex={i === (active ?? selected ?? 0) ? 0 : -1} aria-pressed={i === selected}
                aria-label={mode === 'both' ? `${c.title}: income ${dollars(c.income)}, expenses ${dollars(c.expenses)}, net ${signed(c.net)}` : `${c.title}: ${dollars(valueOf(c))}`}
                onPointerEnter={(e) => { if (e.pointerType === 'mouse') setActive(i); }}
                onClick={() => { setActive(i); onSelect(i); }}
                onFocus={() => setActive(i)}
                onBlur={() => setActive((a) => (a === i ? null : a))}
                onKeyDown={(e) => keyNav(e, i)}
              />
            ))}
          </svg>
        )}
        {col && (
          <div role="status" className="absolute bg-elevated border border-line-strong rounded-[11px] shadow-md pointer-events-none z-10" style={{ top: 8, left: tipLeft, width: TIP_W, padding: '10px 12px' }}>
            <div className="text-[12px] font-bold text-content-2 mb-1.5">{col.title}</div>
            {rows.map((r) => (
              <div key={r.key} className={`flex items-center gap-2 py-0.5 ${r.sub ? 'text-[12px] pl-4 text-content-3' : 'text-[13px]'}`} style={r.bold ? { borderTop: r.key === 'net' ? '1px solid var(--line)' : undefined, marginTop: r.key === 'net' ? 4 : 0, paddingTop: r.key === 'net' ? 5 : undefined } : undefined}>
                {!r.sub && (r.hatch ? <span className="uncategorized-hatch w-2.5 h-2.5 shrink-0 rounded-[3px]" aria-hidden="true" /> : r.color ? <span className="w-2.5 h-2.5 shrink-0 rounded-[3px]" style={{ background: r.color }} /> : <span className="w-2.5 shrink-0" />)}
                <span className={`flex-1 min-w-0 truncate ${r.sub ? '' : 'text-content-2'}`} style={r.bold ? { fontWeight: 700 } : undefined}>{r.label}</span>
                <span className="font-bold tabular-nums" style={r.tone ? { color: r.tone } : undefined}>{r.value}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 mt-1 text-[13px] text-content-3">
        <span>{hint}</span>
        {mode === 'both' && (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'var(--positive)' }} />Income</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: 'var(--negative)' }} />Expenses</span>
            {columns.some((c) => c.unc > 0) && <span className="inline-flex items-center gap-1.5"><span className="uncategorized-hatch w-2.5 h-2.5 rounded-[3px]" aria-hidden="true" />Uncategorized, counted in expenses</span>}
          </span>
        )}
      </div>
    </div>
  );
}
