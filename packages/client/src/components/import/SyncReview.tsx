/** Bank Sync · Step 2 — Review & Import (docs/Import Flow §BANK SYNC step 2). */
import type { Dispatch, SetStateAction } from 'react';
import { VendorAvatar } from '../primitives';
import { ImpCheckbox, VendorCell, CategoryCell, ConfidenceLabel, AmountText, vendorColor, type ImpCategory } from './cells';
import type { ImpSyncRow, AccountMeta, SyncFailure } from './types';
import { ListRow } from '../ListRow';
import { Money } from '../Money';
import { useIsMobile } from '../../hooks/useIsMobile';

export default function SyncReview({
  rows, failures, setRows, selected, setSelected, categories, accountsById, vendorOptions, merchantLogos, onBack, onImport, importing,
}: {
  rows: ImpSyncRow[];
  /** Connections the fetch could not reach; their transactions are missing from rows. */
  failures: SyncFailure[];
  setRows: Dispatch<SetStateAction<ImpSyncRow[]>>;
  selected: Set<number>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  categories: ImpCategory[];
  accountsById: Map<number, AccountMeta>;
  vendorOptions: string[];
  merchantLogos: Map<string, string>;
  onBack: () => void;
  onImport: () => void;
  importing: boolean;
}) {
  const isMobile = useIsMobile();
  const selectedCount = selected.size;
  const importable = rows.filter((r, i) => selected.has(i) && r.categoryId != null).length;
  const allOn = rows.length > 0 && selected.size === rows.length;
  const someOn = selected.size > 0 && !allOn;

  const toggle = (i: number) => setSelected((prev) => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const toggleAll = () => setSelected(() => (allOn ? new Set<number>() : new Set(rows.map((_, i) => i))));
  const setCategory = (i: number, catId: number) => {
    setRows((prev) => prev.map((r, j) => j === i ? { ...r, categoryId: catId, confidence: 1, source: null } : r));
    // Categorizing arms the row for import — except don't re-arm auto-skipped duplicates.
    if (rows[i]?.duplicateStatus !== 'exact') setSelected((prev) => new Set(prev).add(i));
  };
  const setVendor = (i: number, name: string) => setRows((prev) => prev.map((r, j) => j === i ? { ...r, description: name } : r));
  const logoFor = (name: string) => merchantLogos.get(name.trim().toLowerCase());

  return (
    <div>
      <button type="button" onClick={onBack} className="inline-flex items-center gap-[7px] text-[13px] font-semibold text-content-2 cursor-pointer mb-4 hover:text-content transition-colors">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
        Back to selection
      </button>

      {failures.length > 0 && (
        <div role="alert" className="mt-1 px-4 py-3.5 rounded-[14px] border text-sm"
          style={{ background: 'color-mix(in srgb, var(--warning) 10%, transparent)', borderColor: 'color-mix(in srgb, var(--warning) 35%, transparent)' }}>
          <div className="font-bold text-content">{failures.length === 1 ? '1 connection' : `${failures.length} connections`} could not be fetched</div>
          <div className="text-content-2 mt-0.5">Transactions from {failures.length === 1 ? 'it are' : 'them are'} not shown below.</div>
          <ul className="mt-2 flex flex-col gap-1">
            {failures.map((f) => (
              <li key={f.connectionId} className="text-content-2 [overflow-wrap:anywhere]"><span className="font-semibold text-content">{f.label}:</span> {f.message}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="border border-line rounded-[16px] bg-surface overflow-visible shadow-sm" style={{ marginTop: 18 }}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <div className="font-bold text-base text-content">New transactions <span className="text-content-3 font-semibold">· {selectedCount} of {rows.length} selected</span></div>
        </div>

        {/* column head */}
        {isMobile ? (
          <div className="flex items-center gap-1 pl-1 pr-4 border-b border-line">
            <span className="w-11 h-11 flex-none inline-flex items-center justify-center cursor-pointer" onClick={toggleAll}>
              <ImpCheckbox checked={allOn} indeterminate={someOn} onClick={(e) => { e.stopPropagation(); toggleAll(); }} title="Select all" />
            </span>
            <span className="font-mono text-[10.5px] tracking-[0.06em] uppercase text-content-3">Select all</span>
          </div>
        ) : (
        <div className="flex items-center gap-4 px-5 py-2.5 border-b border-line font-mono text-[10.5px] tracking-[0.06em] uppercase text-content-3">
          <ImpCheckbox checked={allOn} indeterminate={someOn} onClick={toggleAll} title="Select all" />
          <span className="w-[74px] flex-none">Date</span>
          <span className="flex-[1.2] min-w-0">Merchant</span>
          <span className="flex-1 min-w-0">Account</span>
          <span className="w-[300px] flex-none">Category</span>
          <span className="w-[110px] flex-none text-right">Amount</span>
        </div>
        )}

        {rows.map((r, i) => {
          const on = selected.has(i);
          const acct = accountsById.get(r.accountId);
          const acctName = acct?.name ?? r.accountName;
          const acctLabel = acct?.lastFour ? `${acctName} (${acct.lastFour})` : acctName;
          if (isMobile) {
            return (
              <ListRow
                key={r.simplefinId}
                className={on ? '' : '!bg-[color-mix(in_srgb,var(--bg)_40%,transparent)]'}
                leading={
                  <span className="w-11 h-11 -ml-3 flex-none inline-flex items-center justify-center cursor-pointer" onClick={() => toggle(i)}>
                    <ImpCheckbox checked={on} onClick={(e) => { e.stopPropagation(); toggle(i); }} />
                  </span>
                }
                title={r.description}
                subtitle={<div className="flex flex-col items-start min-w-0">
                  <CategoryCell categoryId={r.categoryId} categories={categories} grouped={false} onSelect={(c) => setCategory(i, c)} />
                  <span className="text-xs text-content-3 truncate max-w-full">{acctLabel}</span>
                </div>}
                amount={<Money amount={r.amount} showZero />}
                meta={r.date}
              />
            );
          }
          return (
            <div key={r.simplefinId} className="flex items-center gap-4 px-5 py-3.5 border-b border-line" style={{ background: on ? 'transparent' : 'color-mix(in srgb, var(--bg) 40%, transparent)' }}>
              <ImpCheckbox checked={on} onClick={() => toggle(i)} />
              <span className="w-[74px] flex-none font-mono text-xs text-content-3">{r.date}</span>
              <VendorCell value={r.description} note={r.rawDescription && r.rawDescription !== r.description ? r.rawDescription : undefined} options={vendorOptions} onSelect={(v) => setVendor(i, v)} logoSrc={logoFor(r.description)} />
              <div className="flex-1 min-w-0 flex items-center gap-2.5">
                <VendorAvatar name={acctName} src={acct?.logoSrc} color={acct?.color ?? vendorColor(acctName)} size={22} />
                <span className="min-w-0 font-mono text-[11.5px] text-content-2 truncate">{acctLabel}</span>
              </div>
              <div className="w-[300px] flex-none flex items-center gap-2">
                <CategoryCell categoryId={r.categoryId} categories={categories} grouped={false} onSelect={(c) => setCategory(i, c)} />
                <ConfidenceLabel confidence={r.confidence} variant="sync" />
              </div>
              <AmountText amount={r.amount} />
            </div>
          );
        })}
        {rows.length === 0 && <div className="px-5 py-10 text-center text-content-3 text-sm">{failures.length > 0 ? 'No transactions came back from the connections that answered.' : 'No new transactions in this window.'}</div>}
      </div>

      {/* footer */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 md:gap-4 mt-5 px-5 py-4 border border-line rounded-[16px] bg-surface shadow-sm sticky bottom-4">
        <div className="text-[13.5px] text-content-2"><strong className="text-content">{importable} {importable === 1 ? 'transaction' : 'transactions'}</strong> will be added to your ledger.</div>
        <div className="flex gap-2.5 [&>button:last-child]:flex-1 md:[&>button:last-child]:flex-none">
          <button onClick={onBack} className="h-12 px-5 border border-line-strong rounded-[11px] bg-surface-2 text-content font-sans font-semibold text-sm cursor-pointer">Back</button>
          <button onClick={onImport} disabled={importable === 0 || importing}
            className={`h-12 px-[26px] border-none rounded-[11px] ${importable === 0 ? 'text-content-3' : 'text-on-primary'} font-sans font-bold text-sm shadow-sm`}
            style={{ background: importable === 0 ? 'var(--surface-2)' : 'var(--primary)', cursor: importable === 0 ? 'not-allowed' : 'pointer', opacity: importable === 0 ? 0.6 : importing ? 0.7 : 1 }}>
            {importing ? 'Importing…' : importable === 0 ? 'Nothing selected' : `Import ${importable} ${importable === 1 ? 'transaction' : 'transactions'}`}
          </button>
        </div>
      </div>
    </div>
  );
}
