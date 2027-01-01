import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import ResponsiveModal from '../components/ResponsiveModal';
import InlineNotification from '../components/InlineNotification';
import PermissionGate from '../components/PermissionGate';
import Spinner from '../components/Spinner';
import { LoadError } from '../components/settings/ui';
import { ReceiptThumb } from '../components/receipts/ReceiptPicture';
import { apiFetch } from '../lib/api';
import {
  RECEIPTS_CHANGED, STAGES, fmtReceiptMoney, fmtShortDate, fmtAdded, reasonChip, receiptTitle,
  type ReceiptStage, type ReceiptSummary,
} from '../lib/receipts';

const filterIcon = <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" /></svg>;
const plusIcon = <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>;
const cameraIcon = <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" /><circle cx="12" cy="13" r="3.5" /></svg>;

const TONE_STYLE = {
  warn: { color: 'var(--warning)', bg: 'color-mix(in srgb, var(--warning) 12%, transparent)', border: 'color-mix(in srgb, var(--warning) 35%, transparent)' },
  ok: { color: 'var(--positive)', bg: 'color-mix(in srgb, var(--positive) 12%, transparent)', border: 'color-mix(in srgb, var(--positive) 35%, transparent)' },
  wait: { color: 'var(--text-2)', bg: 'transparent', border: 'var(--line-strong)' },
  muted: { color: 'var(--text-3)', bg: 'transparent', border: 'var(--line-strong)' },
} as const;

export function StatusChip({ chip }: { chip: ReturnType<typeof reasonChip> }) {
  const t = TONE_STYLE[chip.tone];
  return (
    <span className="inline-flex items-center h-[22px] px-2.5 rounded-full border text-[11.5px] font-semibold whitespace-nowrap"
      style={{ color: t.color, background: t.bg, borderColor: t.border }}>{chip.text}</span>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function rowDetail(r: ReceiptSummary): string {
  const bits: string[] = [];
  if (r.purchaseDate) bits.push(fmtShortDate(r.purchaseDate));
  else bits.push(`${r.pages > 1 ? `${r.pages} photos · ` : ''}added ${fmtAdded(r.createdAt)}`);
  if (r.purchaseDate && r.cardLastFour) bits.push(`····${r.cardLastFour}`);
  else if (r.purchaseDate && r.tender === 'cash') bits.push('Cash');
  if (r.itemCount > 0) bits.push(plural(r.itemCount, 'item'));
  return bits.join(' · ');
}

export default function ReceiptsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [receipts, setReceipts] = useState<ReceiptSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [search, setSearch] = useState('');
  const asked = searchParams.get('status');
  const filter: ReceiptStage | null = STAGES.some((s) => s.id === asked) ? (asked as ReceiptStage) : null;

  const load = useCallback(() => {
    apiFetch<{ data: ReceiptSummary[] }>('/receipts').then((r) => { setReceipts(r.data); setFailed(false); }).catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    load();
    window.addEventListener(RECEIPTS_CHANGED, load);
    return () => window.removeEventListener(RECEIPTS_CHANGED, load);
  }, [load]);
  // Receipts still being read change by themselves; look again until they settle.
  const reading = receipts?.some((r) => r.reason === 'reading') ?? false;
  useEffect(() => {
    if (!reading) return;
    const t = window.setInterval(load, 4000);
    return () => window.clearInterval(t);
  }, [reading, load]);

  const setFilter = (next: ReceiptStage | null) => setSearchParams((cur) => {
    const p = new URLSearchParams(cur);
    if (next) p.set('status', next); else p.delete('status');
    return p;
  }, { replace: true });
  const addReceipt = () => setSearchParams((cur) => { const p = new URLSearchParams(cur); p.set('addReceipt', '1'); return p; });

  const counts = useMemo(() => {
    const c: Record<ReceiptStage, number> = { needs: 0, waiting: 0, matched: 0, aside: 0 };
    for (const r of receipts ?? []) c[r.stage]++;
    return c;
  }, [receipts]);

  const q = search.trim().toLowerCase();
  const shown = useMemo(() => (receipts ?? []).filter((r) => {
    if (filter && r.stage !== filter) return false;
    if (!q) return true;
    const hay = [r.storeName, r.purchaseDate && fmtShortDate(r.purchaseDate), r.purchaseDate, r.total?.toFixed(2), r.cardLastFour].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  }), [receipts, filter, q]);

  const subtitle = receipts ? [
    counts.needs ? `${counts.needs} ${counts.needs === 1 ? 'needs' : 'need'} you` : null,
    counts.waiting ? `${counts.waiting} waiting for the bank` : null,
  ].filter(Boolean).join(' · ') : undefined;

  const addButton = (
    <PermissionGate permission="transactions.edit">
      <Button onClick={addReceipt}>{plusIcon}Add receipt</Button>
    </PermissionGate>
  );

  return (
    <div>
      <PageHeader
        title="Receipts"
        subtitle={subtitle}
        right={addButton}
        stackRight={false}
        mobileActions={(
          <PermissionGate permission="transactions.edit">
            <button type="button" aria-label="Add a receipt" onClick={addReceipt}>{cameraIcon}</button>
          </PermissionGate>
        )}
      />

      {failed && !receipts ? <LoadError onRetry={load} /> : !receipts ? <div className="py-16 flex justify-center"><Spinner /></div> : receipts.length === 0 ? (
        <div className="rounded-[18px] border border-line bg-surface shadow-sm px-6 py-14 text-center">
          <div className="text-[17px] font-extrabold tracking-tight text-content">No receipts yet</div>
          <p className="text-sm text-content-3 mt-1.5 mb-5 max-w-[420px] mx-auto leading-snug">
            Take a picture of a receipt right after you buy. Ledger reads it, then shows the bank’s charge to attach it to once the bank posts it.
          </p>
          <PermissionGate permission="transactions.edit"><Button onClick={addReceipt}>{plusIcon}Add receipt</Button></PermissionGate>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2.5 mb-4 max-md:flex-col max-md:items-stretch">
            <Button variant="outline" size="sm" onClick={() => setStatusOpen(true)} active={filter !== null} className="max-md:self-start">
              {filterIcon}{filter ? STAGES.find((s) => s.id === filter)!.label : 'Status'}
            </Button>
            <div className="md:ml-auto md:w-[360px] max-md:w-full">
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search store, date or total" aria-label="Search receipts"
                className="w-full h-11 px-3.5 rounded-[11px] bg-surface border border-line-strong text-content text-sm outline-none placeholder:text-content-3" />
            </div>
          </div>

          {counts.needs > 0 && filter !== 'needs' && (
            <InlineNotification type="warning" className="mb-4"
              message={<><strong>{plural(counts.needs, 'receipt')}</strong> {counts.needs === 1 ? 'needs' : 'need'} you</>}
              actions={<button type="button" onClick={() => setFilter('needs')} className="font-semibold underline-offset-2 hover:underline">Show ›</button>} />
          )}

          {shown.length === 0 ? (
            <div className="rounded-[18px] border border-line bg-surface px-6 py-10 text-center text-sm text-content-3">
              {q ? 'No receipt matches that search.' : 'Nothing here.'}{' '}
              {(q || filter) && <button type="button" className="text-primary font-semibold" onClick={() => { setSearch(''); setFilter(null); }}>Clear</button>}
            </div>
          ) : (
            <div className="rounded-[18px] border border-line bg-surface shadow-sm overflow-hidden">
              {STAGES.map(({ id, label }) => {
                const rows = shown.filter((r) => r.stage === id);
                if (!rows.length) return null;
                return (
                  <section key={id} aria-label={label} className="[&:not(:first-child)>div:first-child]:border-t">
                    <div className="flex items-center justify-between px-4 md:px-6 py-2.5 bg-surface-2 border-b border-line">
                      <h2 className="m-0 text-[13px] font-semibold text-content-2">{label}</h2>
                      <span className="font-mono text-xs text-content-3">{plural(rows.length, 'receipt')}</span>
                    </div>
                    {rows.map((r) => {
                      const chip = reasonChip(r);
                      return (
                        <div key={r.id} role="link" tabIndex={0} aria-label={`${receiptTitle(r)}, ${chip.text}`}
                          onClick={() => navigate(`/receipts/${r.id}`)}
                          onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); navigate(`/receipts/${r.id}`); } }}
                          className="flex items-center gap-3 px-4 md:px-6 py-3 min-h-[72px] border-b border-line last:border-b-0 cursor-pointer hover:bg-surface-2/40 active:bg-surface-2 outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                          <ReceiptThumb receiptId={r.id} fileId={r.firstFileId} />
                          <div className="flex-1 min-w-0">
                            <div className="text-[15px] font-semibold text-content truncate">{receiptTitle(r)}</div>
                            <div className="text-[12.5px] text-content-3 truncate mt-0.5">{rowDetail(r)}</div>
                            <div className="md:hidden mt-1.5"><StatusChip chip={chip} /></div>
                          </div>
                          <div className="max-md:hidden"><StatusChip chip={chip} /></div>
                          <div className="text-[15px] font-bold tabular-nums text-content text-right min-w-[64px]">{fmtReceiptMoney(r.cardCharge ?? r.total)}</div>
                          <svg className="max-md:hidden shrink-0 text-content-3" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
                        </div>
                      );
                    })}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}

      <ResponsiveModal isOpen={statusOpen} onClose={() => setStatusOpen(false)} title="Status" description="Show receipts in one group." maxWidth="max-w-[560px]">
        <div role="radiogroup" aria-label="Status" className="flex flex-col gap-1 -mx-2">
          {[{ id: null, label: 'All receipts', n: receipts?.length ?? 0 }, ...STAGES.map((s) => ({ id: s.id as ReceiptStage | null, label: s.label, n: counts[s.id] }))].map((o) => {
            const on = filter === o.id;
            return (
              <button key={o.id ?? 'all'} type="button" role="radio" aria-checked={on} onClick={() => { setFilter(o.id); setStatusOpen(false); }}
                className={`flex items-center justify-between gap-3 px-4 h-12 rounded-[10px] text-sm text-left ${on ? 'bg-primary/10 font-semibold text-content' : 'text-content hover:bg-surface-2'}`}>
                <span>{o.label}</span>
                <span className="flex items-center gap-2 tabular-nums text-content-2">
                  {o.n}
                  {on && <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12l5 5L20 6" /></svg>}
                </span>
              </button>
            );
          })}
        </div>
      </ResponsiveModal>
    </div>
  );
}
