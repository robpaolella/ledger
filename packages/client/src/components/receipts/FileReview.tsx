import { useState } from 'react';
import Button from '../Button';
import InlineNotification from '../InlineNotification';
import ResponsiveModal from '../ResponsiveModal';
import { MAX_PAGES } from './uploads';
import { CheckBox, ICON } from '../settings/ui';
import FileThumbnail from './FileThumbnail';

export default function FileReview({ initial, close, save }: { initial: File[][]; close: () => void; save: (groups: File[][]) => void }) {
  const [groups, setGroups] = useState(initial);
  const [selected, setSelected] = useState<number[]>([]);
  const pages = groups.flat().length;
  function combine() {
    const chosen = groups.filter((_, i) => selected.includes(i)).flat();
    const first = Math.min(...selected);
    setGroups(groups.flatMap((g, i) => i === first ? [chosen] : selected.includes(i) ? [] : [g]));
    setSelected([]);
  }
  const overLimit = selected.reduce((n, i) => n + groups[i].length, 0) > MAX_PAGES;
  return <ResponsiveModal isOpen onClose={close} title={`${pages} ${pages === 1 ? 'file' : 'files'} chosen`} description="Each file becomes its own receipt unless you combine them." footer={<div className="flex flex-wrap justify-end gap-2 max-md:flex-col-reverse">
    {groups.length > 1 && <Button variant="outline" disabled={selected.length < 2 || overLimit} onClick={combine}>Combine into one receipt</Button>}
    <Button onClick={() => save(groups)}>Add {groups.length} {groups.length === 1 ? 'receipt' : 'receipts'}</Button>
  </div>}>
    <div className="divide-y divide-line">{groups.map((g, i) => <div className="flex items-center gap-2 py-2" key={i}>
      <label className="flex flex-1 min-w-0 min-h-11 items-center gap-3">
        {groups.length > 1 && <><input type="checkbox" className="peer sr-only" checked={selected.includes(i)} onChange={e => setSelected(e.target.checked ? [...selected, i] : selected.filter(n => n !== i))} /><CheckBox checked={selected.includes(i)} className="peer-focus-visible:ring-2 peer-focus-visible:ring-ring" /></>}
        <span className="flex max-w-20 shrink-0 -space-x-3">{g.slice(0, 3).map((file,j) => <FileThumbnail key={j} file={file}/>)}</span>
        <span className="min-w-0 break-words text-sm font-bold text-content">{g.map(f => f.name).join(', ')}<small className="block font-normal text-content-2">{g.length > 1 ? `${g.length} pages · one receipt` : 'Ready to add'}</small></span>
      </label>
      {g.length > 1 && <Button variant="ghost" size="row" onClick={() => { setGroups(groups.flatMap((item, j) => j === i ? item.map(f => [f]) : [item])); setSelected([]); }}>Separate</Button>}
      <Button iconOnly variant="ghost" aria-label={`Remove ${g.map(f => f.name).join(', ')}`} onClick={() => { if (groups.length === 1) close(); else { setGroups(groups.filter((_, j) => i !== j)); setSelected([]); } }}>{ICON.x}</Button>
    </div>)}</div>
    {overLimit ? <InlineNotification type="warning" className="mt-3" message={`A receipt can have up to ${MAX_PAGES} pages.`}/> : groups.length > 1 &&
      <div className="mt-3 flex items-start gap-2 rounded-md border border-line bg-surface-2 p-3 text-sm text-content-2"><span aria-hidden="true" className="mt-1 shrink-0">{ICON.link}</span><p>Two of these are pages of the same receipt? Select both and choose <strong className="text-content">Combine into one receipt</strong>.</p></div>}
  </ResponsiveModal>;
}
