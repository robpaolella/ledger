import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Button from '../Button';
import ConfirmDeleteButton from '../ConfirmDeleteButton';
import { ReceiptThumb } from './ReceiptPicture';
import { useToast } from '../../context/ToastContext';
import { apiFetch, ApiError } from '../../lib/api';
import {
  RECEIPTS_CHANGED, fmtReceiptMoney, fmtShortDate, notifyReceiptsChanged, receiptTitle,
  type ReceiptDetail, type ReceiptSummary,
} from '../../lib/receipts';

const receiptIcon = (size: number) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 2v20l2-1.5L8 22l2-1.5L12 22l2-1.5L16 22l2-1.5L20 22V2l-2 1.5L16 2l-2 1.5L12 2l-2 1.5L8 2 6 3.5 4 2Z" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>
);

/** The small mark on a transaction row that has a receipt attached. */
export function ReceiptTag({ title = 'Has a receipt' }: { title?: string }) {
  return <span role="img" aria-label={title} title={title} className="shrink-0 inline-flex text-content-3">{receiptIcon(14)}</span>;
}

/**
 * The Receipt section of a transaction's window: the attached receipt with its picture and items,
 * or, when there is none, the unmatched receipts that fit this charge.
 * `charge` joins what the server weighs to decide a fit (date, amount, card, description, store).
 */
export default function TransactionReceipt({ transactionId, charge, canEdit }: { transactionId: number; charge: string; canEdit: boolean }) {
  const navigate = useNavigate();
  const { addToast } = useToast();
  const [linked, setLinked] = useState<ReceiptDetail | null | undefined>(undefined);
  const [fits, setFits] = useState<ReceiptSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);

  // Only the newest question's answer is shown: a slower answer about the charge as it was before an edit
  // would otherwise offer a receipt that no longer fits. A failed question shows no suggestions.
  const load = useCallback(async () => {
    const ask = ++asked.current;
    const newest = () => ask === asked.current;
    try {
      const matched = (await apiFetch<{ data: ReceiptSummary[] }>('/receipts?matched=1')).data.find((r) => r.transactionId === transactionId);
      if (matched) {
        const detail = (await apiFetch<{ data: ReceiptDetail }>(`/receipts/${matched.id}`)).data;
        if (newest()) { setLinked(detail); setFits([]); }
        return;
      }
      const found = (await apiFetch<{ data: ReceiptSummary[] }>(`/receipts?state=open&matched=0&fits=${transactionId}`)).data;
      if (newest()) { setLinked(null); setFits(found); }
    } catch {
      if (newest()) { setLinked(null); setFits([]); }
    }
  }, [transactionId]);
  // An edit to the charge drops its old suggestions at once, before the server answers again.
  useEffect(() => {
    setFits([]);
    load();
    window.addEventListener(RECEIPTS_CHANGED, load);
    return () => window.removeEventListener(RECEIPTS_CHANGED, load);
  }, [load, charge]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); notifyReceiptsChanged(); addToast(done); }
    catch (e) { addToast(e instanceof ApiError ? e.message : 'That did not work. Try again.', 'error'); }
    finally { setBusy(false); }
  };

  if (linked === undefined) return null;
  const box = 'mb-8 rounded-[12px] border border-line';
  const head = (right?: React.ReactNode) => (
    <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-line">
      <span className="text-[13px] font-semibold text-content-2">Receipt</span>{right}
    </div>
  );

  if (linked) {
    return (
      <div className={box}>
        {head(<span className="inline-flex items-center h-[22px] px-2.5 rounded-full border text-[11.5px] font-semibold" style={{ color: 'var(--positive)', borderColor: 'color-mix(in srgb, var(--positive) 35%, transparent)', background: 'color-mix(in srgb, var(--positive) 12%, transparent)' }}>Matched</span>)}
        <div className="p-4 flex gap-3">
          <ReceiptThumb receiptId={linked.id} fileId={linked.files[0]?.id ?? null} size={56} />
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-bold text-content truncate">{receiptTitle(linked)}{linked.purchaseDate ? ` · ${fmtShortDate(linked.purchaseDate)}` : ''}</div>
            <div className="text-[12.5px] text-content-3 mt-0.5">
              {[linked.items.length ? `${linked.items.length} ${linked.items.length === 1 ? 'item' : 'items'}` : null, linked.tax != null ? `tax ${fmtReceiptMoney(linked.tax)}` : null, linked.cardLastFour ? `····${linked.cardLastFour}` : null].filter(Boolean).join(' · ')}
            </div>
            <div className="flex flex-wrap gap-2 mt-3">
              <Button variant="outline" size="row" onClick={() => navigate(`/receipts/${linked.id}`)}>View picture</Button>
              {canEdit && <ConfirmDeleteButton label="Unmatch" confirmLabel="Unmatch?" disabled={busy} className="md:h-[34px]! px-3.5! rounded-[9px]! text-label!"
                onConfirm={() => act(() => apiFetch(`/receipts/${linked.id}/unmatch`, { method: 'POST' }), 'Receipt unmatched')} />}
            </div>
          </div>
        </div>
        {linked.items.length > 0 && (
          <ul className="list-none m-0 px-4 pb-2 border-t border-line">
            {linked.items.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-3 py-2.5 border-b border-line last:border-b-0 text-sm">
                <span className="truncate text-content">{i.description}</span><span className="tabular-nums font-semibold">{fmtReceiptMoney(i.amount)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className={box}>
      {head()}
      <div className="p-4 flex flex-col gap-3">
        {fits.length > 0 ? fits.map((r) => {
          // The receipt page explains these cautions beside its own Attach, so such a receipt is opened there.
          const cautions = [r.reason === 'possible_duplicate' ? 'Possible duplicate' : null, r.fitCard === 'conflict' ? 'Different card' : null].filter(Boolean);
          return (
            <div key={r.id} className="flex items-center gap-3">
              <ReceiptThumb receiptId={r.id} fileId={r.firstFileId} size={44} />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-content truncate">{receiptTitle(r)}{r.purchaseDate ? ` · ${fmtShortDate(r.purchaseDate)}` : ''}</div>
                <div className="text-[12.5px] text-content-3">
                  {fmtReceiptMoney(r.cardCharge ?? r.total)} · {cautions.length
                    ? <span className="font-semibold" style={{ color: 'var(--warning)' }}>{cautions.join(' · ')}</span>
                    : 'one in your inbox fits this charge'}
                </div>
              </div>
              {cautions.length
                ? <Button variant="outline" size="row" onClick={() => navigate(`/receipts/${r.id}`)}>Open receipt</Button>
                : canEdit && <Button size="row" disabled={busy} onClick={() => act(() => apiFetch(`/receipts/${r.id}/match`, { method: 'POST', body: JSON.stringify({ transactionId }) }), 'Receipt attached')}>Attach</Button>}
            </div>
          );
        }) : <p className="text-sm text-content-3 m-0">No receipt is attached to this charge.</p>}
        {canEdit && <Link to="/receipts?addReceipt=1" className="text-[13px] font-semibold text-primary">Add a receipt</Link>}
      </div>
    </div>
  );
}
