import Button from '../Button';
import { ICON } from '../settings/ui';
import ResponsiveModal from '../ResponsiveModal';
import { MAX_PAGES } from './uploads';
import type { Shot } from './photos';

export function ShotImage({ shot, label, className }: { shot: Shot; label: string; className: string }) {
  return shot.preview ? <img src={shot.preview} alt={label} className={className} /> : <span className={`${className} inline-flex items-center justify-center bg-surface-2 text-xs text-content-2`}>No preview</span>;
}
export default function SectionReview({ shots, change, retake, more, done, close }: {
  shots: Shot[]; change: (s: Shot[]) => void; retake: (i: number) => void; more: () => void; done: () => void; close: () => void;
}) {
  const n = shots.length;
  function move(i: number, delta: number) {
    const next = [...shots]; [next[i], next[i + delta]] = [next[i + delta], next[i]]; change(next);
  }
  return <ResponsiveModal isOpen onClose={close} title={`One receipt, ${n} ${n === 1 ? 'section' : 'sections'}`} description="Top to bottom. Retake any section that looks blurry." footer={<div className="grid gap-2">
    <Button onClick={done} disabled={!n}>Done, use 1 receipt</Button>
    <Button variant="outline" onClick={more} disabled={n >= MAX_PAGES}>{n >= MAX_PAGES ? `${MAX_PAGES}-section limit` : 'Add another section'}</Button>
  </div>}>
    <ol className="divide-y divide-line">{shots.map((shot, i) => <li key={i} className="flex gap-3 py-3">
      <ShotImage shot={shot} label={`Photo of section ${i + 1}`} className="w-14 h-20 rounded-sm bg-surface-2 object-contain" />
      <div className="min-w-0 flex-1"><strong>Section {i + 1}</strong><p className={`text-xs ${shot.warnings.length ? 'text-warning' : 'text-content-2'}`}>{shot.warnings.join(' ') || 'Sharp'}</p>
        <div className="mt-1 flex flex-wrap gap-1">
          <Button variant="outline" size="row" iconOnly aria-label={`Move section ${i + 1} up`} disabled={!i} onClick={() => move(i, -1)}>↑</Button>
          <Button variant="outline" size="row" iconOnly aria-label={`Move section ${i + 1} down`} disabled={i === n - 1} onClick={() => move(i, 1)}>↓</Button>
          <Button variant="outline" size="row" aria-label={`Retake section ${i + 1}`} onClick={() => retake(i)}>Retake</Button>
          <Button variant="outline" size="row" iconOnly aria-label={`Remove section ${i + 1}`} onClick={() => change(shots.filter((_, j) => i !== j))}>{ICON.x}</Button>
        </div>
      </div>
    </li>)}</ol>
    {n > 0 && <div className="rounded-md bg-surface-2 p-3 text-sm text-content-2"><strong className="text-content">Enough?</strong> Yes, when section 1 starts at the store name and section {n} includes TOTAL and the card line. Rewards and survey lines can be left out.
      <div className="mt-3 grid gap-2">{n === 1
        ? <ShotImage shot={shots[0]} label="First and last section" className="mx-auto w-full max-w-sm rounded-sm object-contain" />
        : [0, n - 1].map((i,k) => <figure key={i}>
          <figcaption className="mb-1 text-xs font-semibold text-content-2">{k ? `Bottom of section ${n}` : 'Top of section 1'}</figcaption>
          <ShotImage shot={shots[i]} label={k ? 'Bottom of last section' : 'Top of first section'} className={`h-24 w-full rounded-sm object-cover ${k ? 'object-bottom' : 'object-top'}`} />
        </figure>)}
      </div>
    </div>}
  </ResponsiveModal>;
}
