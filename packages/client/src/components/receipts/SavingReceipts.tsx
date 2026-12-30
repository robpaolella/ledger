import { useEffect, useRef } from 'react';
import { useDialogLayer } from '../../hooks/useDialogLayer';
import FileThumbnail from './FileThumbnail';
import type { RowProgress } from './uploads';

// After Add a dismiss or swipe cannot cancel a request the server may have committed.
export default function SavingReceipts({ groups, progress }: { groups: File[][]; progress: RowProgress[] }) {
  const panel = useRef<HTMLDivElement>(null);
  useDialogLayer(panel, true, () => {});
  useEffect(() => panel.current?.focus(), []);
  return <div className="fixed inset-0 z-[90] grid items-end md:place-items-center md:p-6" style={{ background: 'var(--bg-modal)' }}>
    <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="receipt-saving-title" className="w-full max-h-[92dvh] overflow-y-auto rounded-t-[20px] border border-line bg-elevated p-5 pb-[max(20px,env(safe-area-inset-bottom))] shadow-md outline-none md:max-w-[30rem] md:rounded-[18px] md:p-6">
      <h2 id="receipt-saving-title" className="text-lg font-extrabold text-content">Adding receipts</h2>
      <ul aria-label="Files being added" className="mt-3 divide-y divide-line">{groups.map((files, i) => {
        const { state, percent } = progress[i];
        const label = state === 'waiting' ? 'Waiting' : state === 'sending' ? `${percent}% uploaded` : state === 'saving' ? 'Saving…' : state === 'saved' ? 'Uploaded · reading' : 'Not all files were added';
        return <li key={i} className="flex items-center gap-3 py-2">
          <span className="flex max-w-20 shrink-0 -space-x-3">{files.slice(0, 3).map((file, j) => <FileThumbnail file={file} key={j}/>)}</span>
          <div className="min-w-0 flex-1"><strong className="break-words text-sm text-content">{files.map(f => f.name).join(', ')}</strong>
            <p className="text-xs text-content-2">{files.length > 1 && `${files.length} pages · `}{label}</p>
            <progress aria-label={`Upload progress: ${files.map(f => f.name).join(', ')}`} value={percent} max={100} className="mt-1 block h-1.5 w-full overflow-hidden rounded-full bg-surface-2 [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-surface-2 [&::-webkit-progress-value]:bg-primary"/>
          </div>
        </li>;
      })}</ul>
      <p role="status" className="mt-3 text-sm text-content-2">{progress.filter(p => p.state === 'saved').length} of {groups.length} {groups.length === 1 ? 'receipt' : 'receipts'} saved.</p>
    </div>
  </div>;
}
