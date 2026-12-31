import { useCallback, useMemo, useRef, useState } from 'react';
import { formatMoney } from '@ledger/shared';
import { useTheme } from '../../context/ThemeContext';
import { resolveTokenColor } from '../../lib/categoryMeta';
import { inkOn, labelFor, type Piece } from '../../lib/reportsChart';

export interface BarPiece extends Piece { color: string; emoji: string }

interface Props {
  pieces: BarPiece[];
  /** Key of the piece pointed at, so a stationary pointer keeps its piece when the pieces change. */
  hovered: string | null;
  onHover: (key: string | null) => void;
  onDrill: (name: string) => void;
  height: number;
}

const dollars = (v: number) => formatMoney(v, { kind: 'balance', precision: 'whole', showZero: true }).text;

let canvas: CanvasRenderingContext2D | null = null;
function measure(text: string, bold: boolean): number {
  canvas ??= document.createElement('canvas').getContext('2d');
  if (!canvas) return text.length * 7;
  canvas.font = `${bold ? 700 : 500} 11px ${getComputedStyle(document.body).fontFamily}`;
  return canvas.measureText(text).width;
}

/** The "where the range's income went" bar, with names and shares inside the pieces that fit them. */
export default function MoneyFlowBar({ pieces, hovered, onHover, onDrill, height }: Props) {
  const { theme } = useTheme();
  const [barW, setBarW] = useState(0);
  const roRef = useRef<ResizeObserver | null>(null);
  const barRef = useCallback((el: HTMLDivElement | null) => {
    roRef.current?.disconnect();
    if (el) {
      const ro = new ResizeObserver((e) => setBarW(e[0]?.contentRect.width ?? 0));
      ro.observe(el);
      roRef.current = ro;
      setBarW(el.getBoundingClientRect().width);
    }
  }, []);

  // Whole device pixels for the gaps and every edge, so all gaps render at one width at any DPR.
  const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
  const gapDev = Math.max(1, Math.round(2 * dpr));
  const widths = useMemo(() => {
    if (!(barW > 0) || pieces.length === 0) return [];
    const avail = Math.max(0, Math.round(barW * dpr) - gapDev * (pieces.length - 1));
    const w = pieces.map((p) => Math.round(Math.max(0, p.pct) * avail));
    let mi = 0;
    for (let i = 1; i < w.length; i++) if (w[i] > w[mi]) mi = i;
    w[mi] = Math.max(0, w[mi] + (avail - w.reduce((a, b) => a + b, 0)));
    return w.map((d) => d / dpr);
  }, [barW, pieces, dpr, gapDev]);

  // Ink is picked from each piece's resolved colour in the current theme.
  const inks = useMemo(() => pieces.map((p) => {
    if (p.kind === 'saved' || p.kind === 'unc') return 'var(--text)';
    const token = /^var\((--[\w-]+)\)$/.exec(p.color)?.[1];
    return inkOn(token ? resolveTokenColor(token) : p.color);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [pieces, theme]);

  return (
    <div ref={barRef} className="relative flex" style={{ height, columnGap: gapDev / dpr }}>
      {pieces.map((p, i) => {
        const w = widths[i];
        const label = p.kind === 'unc' || w == null ? null : labelFor(w, p.emoji ? `${p.emoji} ${p.name}` : p.name, p.pct, p.amount, measure);
        const first = i === 0, last = i === pieces.length - 1;
        const dimmed = hovered != null && hovered !== p.key;
        const cls = `relative overflow-hidden${p.kind === 'unc' ? ' uncategorized-hatch-bar' : ''}${p.kind === 'saved' ? ' saved-bar' : ''}`;
        return (
          <div key={p.key} className={cls}
            role={p.drill ? 'button' : undefined} tabIndex={p.drill ? 0 : undefined}
            aria-label={`${p.name}, ${dollars(p.amount)}, ${(p.pct * 100).toFixed(1)}%`}
            title={`${p.name} · ${dollars(p.amount)} · ${(p.pct * 100).toFixed(1)}%`}
            onClick={() => p.drill && onDrill(p.drill)}
            onKeyDown={(e) => { if (p.drill && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onDrill(p.drill); } }}
            onMouseEnter={() => onHover(p.key)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(p.key)} onBlur={() => onHover(null)}
            style={{
              ...(widths.length ? { width: w, flex: 'none' } : { flexGrow: Math.max(0, p.pct), flexBasis: 0, minWidth: 0 }),
              ...(p.kind === 'unc' || p.kind === 'saved' ? {} : { background: p.color }),
              borderRadius: `${first ? 6 : 0}px ${last ? 6 : 0}px ${last ? 6 : 0}px ${first ? 6 : 0}px`,
              cursor: p.drill ? 'pointer' : 'default', opacity: dimmed ? 0.55 : 1, transition: 'opacity .12s ease',
              color: inks[i], padding: '0 8px', display: 'flex', flexDirection: 'column', justifyContent: 'center',
            }}>
            {label && (
              <>
                {label.name != null && <span className="text-[11px] font-bold leading-[1.25] whitespace-nowrap">{label.name}</span>}
                <span className={`text-[11px] leading-[1.25] whitespace-nowrap tabular-nums ${label.name == null ? 'font-bold' : 'font-medium'}`}>{label.detail}</span>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
