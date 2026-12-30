import { useEffect, useRef } from 'react';
import { useDialogLayer } from '../../hooks/useDialogLayer';
import Spinner from '../Spinner';

// A multipart request may already be committed when a browser abandons it.
// Unlike an editable sheet, this short status cannot be swiped away or cancelled.
export default function SavingReceipts({ count, total }: { count: number; total: number }) {
  const panel = useRef<HTMLDivElement>(null);
  useDialogLayer(panel, true, () => {});
  useEffect(() => panel.current?.focus(), []);
  return <div className="fixed inset-0 z-[90] grid place-items-center px-5" style={{ background: 'var(--bg-modal)' }}>
    <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="receipt-saving-title" className="w-full max-w-sm space-y-3 rounded-card border border-line bg-elevated p-5 shadow-md outline-none">
      <h2 id="receipt-saving-title" className="flex items-center gap-2 font-bold"><Spinner inline size={16}/> Adding receipts</h2>
      <p role="status" className="text-sm text-content-2">{count} of {total} {total === 1 ? 'file' : 'files'} processed.</p>
      <div className="h-1 overflow-hidden rounded-full bg-surface-2"><div className="h-full bg-primary transition-all" style={{ width: `${count * 100 / total}%` }}/></div>
    </div>
  </div>;
}
