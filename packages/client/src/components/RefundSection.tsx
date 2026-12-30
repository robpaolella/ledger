import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, ApiError } from '../lib/api';
import { Money } from './Money';
import Button from './Button';
import ResponsiveModal from './ResponsiveModal';
import { VendorAvatar } from './primitives';
import { RefundTag } from './badges';
import { useToast } from '../context/ToastContext';

interface Purchase {
  id: number; date: string; description: string; amount: number;
  merchant: { id: number; name: string; logoUrl: string | null } | null;
  account: { id: number; name: string; lastFour: string | null };
  category: { id: number; displayName: string; subName: string } | null;
}
type Candidate = Purchase & { sameAccount: boolean; days: number; exact: boolean; proposedCategory: { subName: string; displayName: string } | null };
type Panel =
  | { role: 'none' }
  | { role: 'purchase'; amount: number; refunded: number; remaining: number; status: 'refunded' | 'partly'; refunds: (Purchase & { linkedBy: string; covers: number })[] }
  | { role: 'credit'; state: 'paired'; purchase: Purchase; linkedBy: string; categoryCopied: { subName: string } | null }
  | { role: 'credit'; state: 'question'; reason: string | null; candidates: Candidate[]; more: number }
  | { role: 'credit'; state: 'unpaired'; reason: string };

const labelCls = 'text-[13px] font-semibold text-content-2 mb-2';
const noteCls = 'text-[12px] text-content-3 m-0';
const shortDate = (s: string) => new Date(`${s}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const seller = (p: Purchase) => p.merchant?.name || p.description;
const acct = (a: Purchase['account']) => (a.lastFour ? `${a.name} (${a.lastFour})` : a.name);

/**
 * The transaction panel's Refund section: a paired credit says what it refunds and offers Unlink;
 * an unsure credit asks which purchase it refunds; a purchase lists the refunds against it.
 * Renders nothing for a transaction refunds have no part in.
 */
export default function RefundSection({ txnId, creditAmount, canEdit, refreshKey, onChanged, onOpenTransaction }: {
  txnId: number;
  /** The transaction's stored amount (negative for a credit), for the question's wording. */
  creditAmount: number;
  canEdit: boolean;
  /** Changes whenever the panel's transaction was reloaded, so this section reads again too. */
  refreshKey?: unknown;
  /** Called after a pair, unlink or answer so the page reloads its lists. */
  onChanged: () => void | Promise<void>;
  onOpenTransaction: (id: number) => void;
}) {
  const { addToast } = useToast();
  const [data, setData] = useState<Panel | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const res = await apiFetch<{ data: Panel }>(`/refunds/${txnId}`);
      if (mine === seq.current) setData(res.data);
    } catch { if (mine === seq.current) setData(null); }
  }, [txnId]);
  useEffect(() => { setData(null); void load(); }, [load, refreshKey]);

  const run = async (call: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    try {
      const message = await call();
      addToast(message, 'success');
      setPickerOpen(false);
      await load();
      await onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) await load();
      addToast(err instanceof ApiError && (err.status === 400 || err.status === 409) ? err.message : 'Could not update the refund', 'error');
    } finally { setBusy(false); }
  };
  const pair = (p: Purchase) => run(async () => {
    await apiFetch(`/refunds/${txnId}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ purchaseId: p.id }) });
    return `Refund paired with ${seller(p)} · ${shortDate(p.date)}`;
  });
  const unlink = () => run(async () => {
    const res = await apiFetch<{ data: { categoryId: number | null; restored: boolean } }>(`/refunds/${txnId}`, { method: 'DELETE' });
    const back = res.data.restored ? ` — back to ${await restoredName(res.data.categoryId)}` : '';
    return `Refund unlinked${back}`;
  });
  const none = () => run(async () => {
    const candidateIds = data?.role === 'credit' && data.state === 'question' ? data.candidates.map((c) => c.id) : [];
    await apiFetch(`/refunds/${txnId}/dismiss`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ candidateIds }) });
    return 'Kept as a separate credit';
  });

  if (!data || data.role === 'none') return null;

  return (
    <div className="mb-8" data-testid="refund-section">
      <div className={labelCls}>Refund</div>

      {data.role === 'purchase' && (
        <div className="rounded-[11px] border border-line p-3 bg-surface-2">
          <div className="flex items-center gap-2 mb-2">
            <RefundTag kind={data.status} />
            <span className="text-[13px] font-semibold text-content">
              {data.status === 'refunded' ? 'Fully refunded' : 'Partly refunded'}: <Money amount={-data.refunded} className="font-semibold" /> of <Money amount={data.amount} className="font-semibold" /> back
            </span>
          </div>
          <ul className="list-none m-0 p-0">
            {data.refunds.map((r) => (
              <li key={r.id} className="flex items-center gap-2 py-1.5 border-t border-line first:border-t-0 text-[13px]">
                <span className="flex-1 min-w-0 truncate">{shortDate(r.date)} · {acct(r.account)}</span>
                <Money amount={-r.covers} className="font-semibold shrink-0" />
                <button type="button" onClick={() => onOpenTransaction(r.id)} className="text-primary font-semibold text-[12.5px] bg-transparent border-none cursor-pointer px-1 min-h-8">Open</button>
              </li>
            ))}
          </ul>
          <p className={`${noteCls} mt-2`}>Each row stays in its own month, so budgets and reports keep counting the refund when it arrived.</p>
        </div>
      )}

      {data.role === 'credit' && data.state === 'paired' && (
        <div className="rounded-[11px] border border-line p-3 bg-surface-2">
          <div className="flex items-center gap-2 mb-1.5">
            <RefundTag kind="refund" />
            <span className="text-[13px] font-semibold text-content truncate min-w-0">Refund of {seller(data.purchase)} · {shortDate(data.purchase.date)}</span>
          </div>
          <p className={noteCls}>
            <Money amount={data.purchase.amount} className="font-semibold" /> on {acct(data.purchase.account)}.
            {data.categoryCopied
              ? ` Category ${data.categoryCopied.subName} copied from the purchase · ${data.linkedBy === 'auto' ? 'matched automatically' : 'paired by you'}.`
              : ` ${data.linkedBy === 'auto' ? 'Matched automatically' : 'Paired by you'}.`}
          </p>
          <div className="flex flex-wrap gap-2 mt-2.5">
            <Button variant="secondary" size="row" className="max-md:min-h-11" onClick={() => onOpenTransaction(data.purchase.id)}>Open purchase</Button>
            {canEdit && <Button variant="secondary" size="row" className="max-md:min-h-11" onClick={() => setPickerOpen(true)}>Change purchase</Button>}
            {canEdit && <Button variant="secondary" size="row" className="max-md:min-h-11" loading={busy} onClick={unlink}>Unlink — keep as a separate credit</Button>}
          </div>
        </div>
      )}

      {data.role === 'credit' && data.state === 'question' && (
        <div className="rounded-[11px] border p-3" style={{ borderColor: 'color-mix(in srgb, var(--warning) 45%, var(--line))', background: 'color-mix(in srgb, var(--warning) 8%, transparent)' }}>
          <div className="text-[13px] font-semibold" style={{ color: 'var(--warning)' }}>Possible refund</div>
          <div className="text-[14px] font-semibold text-content mt-0.5">Which purchase does this <Money amount={creditAmount} /> refund?</div>
          {data.reason && <p className={`${noteCls} mt-0.5`}>{data.reason}</p>}
          <ul className="list-none m-0 mt-2.5 p-0 flex flex-col gap-2">
            {data.candidates.map((c) => (
              <li key={c.id} className="flex items-center gap-2.5 rounded-[10px] border border-line bg-surface p-2.5">
                <VendorAvatar name={seller(c)} src={c.merchant?.logoUrl || undefined} size={30} />
                <div className="flex-1 min-w-0">
                  <div className="text-[13.5px] font-semibold text-content truncate">{seller(c)} · {shortDate(c.date)}</div>
                  <div className="text-[12px] text-content-3 truncate"><Money amount={c.amount} /> · {acct(c.account)}</div>
                  {c.proposedCategory && <div className="text-[12px] text-content-2">Would file as <span className="font-semibold text-content">{c.proposedCategory.displayName || c.proposedCategory.subName}</span></div>}
                </div>
                {canEdit && <Button size="row" className="max-md:min-h-11 shrink-0" loading={busy} onClick={() => pair(c)}>Pair</Button>}
              </li>
            ))}
          </ul>
          {canEdit && (
            <div className="flex flex-wrap gap-2 mt-2.5">
              <Button variant="secondary" size="row" className="max-md:min-h-11" onClick={() => setPickerOpen(true)}>Find another purchase</Button>
              <Button variant="secondary" size="row" className="max-md:min-h-11" loading={busy} onClick={none}>None of these</Button>
            </div>
          )}
        </div>
      )}

      {data.role === 'credit' && data.state === 'unpaired' && (
        <div className="rounded-[11px] border border-line p-3 bg-surface-2">
          <p className={noteCls}>Not paired. {data.reason}</p>
          {canEdit && <Button variant="secondary" size="row" className="max-md:min-h-11 mt-2.5" onClick={() => setPickerOpen(true)}>Link to the purchase it refunds</Button>}
        </div>
      )}

      {data.role === 'credit' && (
        <PurchasePicker open={pickerOpen} creditId={txnId} busy={busy} onClose={() => setPickerOpen(false)} onPick={pair} />
      )}
    </div>
  );
}

async function restoredName(categoryId: number | null): Promise<string> {
  if (categoryId == null) return 'uncategorized';
  try {
    const res = await apiFetch<{ data: { id: number; sub_name: string }[] }>('/categories');
    return res.data.find((c) => c.id === categoryId)?.sub_name ?? 'its earlier category';
  } catch { return 'its earlier category'; }
}

/** Search purchases the credit could refund: the 120 days before it, same seller first. */
function PurchasePicker({ open, creditId, busy, onClose, onPick }: {
  open: boolean; creditId: number; busy: boolean; onClose: () => void; onPick: (p: Purchase) => void;
}) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<(Purchase & { sameSeller: boolean })[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const res = await apiFetch<{ data: (Purchase & { sameSeller: boolean })[] }>(`/refunds/${creditId}/purchases?q=${encodeURIComponent(q)}`);
        if (live) setRows(res.data);
      } catch { if (live) setRows([]); }
    }, q ? 200 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [open, creditId, q]);
  useEffect(() => { if (!open) { setQ(''); setRows(null); } }, [open]);

  return (
    <ResponsiveModal isOpen={open} onClose={onClose} title="Find the purchase it refunds" description="Purchases from the 120 days before this credit that are at least its amount.">
      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, amount or date…" aria-label="Search purchases"
        className="w-full h-11 px-3.5 rounded-[11px] bg-surface-2 border border-line text-content text-[15px] outline-none mb-3" />
      {rows === null ? <p className="text-sm text-content-3 m-0">Loading…</p>
        : rows.length === 0 ? <p className="text-sm text-content-3 m-0">No purchase fits{q ? ` “${q}”` : ''}.</p>
        : (
          <ul className="list-none m-0 p-0">
            {rows.map((p) => (
              <li key={p.id}>
                <button type="button" disabled={busy} onClick={() => onPick(p)}
                  className="flex items-center gap-3 w-full text-left px-1 py-2.5 min-h-12 border-t border-line first:border-t-0 bg-transparent cursor-pointer hover:bg-surface-2 outline-none focus-visible:ring-2 focus-visible:ring-primary">
                  <VendorAvatar name={seller(p)} src={p.merchant?.logoUrl || undefined} size={32} />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[14px] font-semibold text-content truncate">{seller(p)}</span>
                    <span className="block text-[12px] text-content-3 truncate">{shortDate(p.date)} · {acct(p.account)}{p.sameSeller ? ' · same seller' : ''}</span>
                  </span>
                  <Money amount={p.amount} className="font-semibold text-[14px] shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        )}
    </ResponsiveModal>
  );
}
