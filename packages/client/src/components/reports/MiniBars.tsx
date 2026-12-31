interface Props {
  values: number[];
  /** 'up' and 'down' draw one colour from the baseline; 'signed' rises in green above a midline and drops in red below it. */
  tone: 'up' | 'down' | 'signed';
}

const W = 10, GAP = 3, H = 30;

/** A 30px strip of one bar per chart period under a top card; the latest bar is at full strength. */
export default function MiniBars({ values, tone }: Props) {
  const n = values.length;
  if (n === 0) return null;
  const signed = tone === 'signed';
  const peak = Math.max(1e-9, ...values.map((v) => Math.abs(v)));
  const mid = signed ? H / 2 : H;
  const room = signed ? H / 2 - 1 : H - 1;
  return (
    <svg viewBox={`0 0 ${n * (W + GAP) - GAP} ${H}`} preserveAspectRatio="none" width="100%" height={H} className="block mt-3.5" aria-hidden="true">
      {signed && <line x1="0" x2={n * (W + GAP) - GAP} y1={mid} y2={mid} stroke="var(--line-strong)" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
      {values.map((v, i) => {
        const h = Math.max(v === 0 ? 0 : 1.5, (Math.abs(v) / peak) * room);
        const green = tone === 'up' || (signed && v >= 0);
        return (
          <rect key={i} x={i * (W + GAP)} width={W} y={signed && v < 0 ? mid : mid - h} height={h}
            fill={green ? 'var(--positive)' : 'var(--negative)'} opacity={i === n - 1 ? 1 : 0.4} />
        );
      })}
    </svg>
  );
}
