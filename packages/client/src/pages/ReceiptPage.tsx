import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { MobileBar, PageTitle } from '../components/PageHeader';
import Button from '../components/Button';
import ConfirmDeleteButton from '../components/ConfirmDeleteButton';
import ResponsiveModal from '../components/ResponsiveModal';
import InlineNotification from '../components/InlineNotification';
import Spinner from '../components/Spinner';
import CurrencyInput from '../components/CurrencyInput';
import ReceiptViewer from '../components/receipts/ReceiptPicture';
import { Card, CardHeader, Caption, LoadError, inputCls } from '../components/settings/ui';
import { StatusChip } from './ReceiptsPage';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { apiFetch, ApiError } from '../lib/api';
import {
  countFiles, fmtAdded, fmtLongDate, fmtReceiptMoney, fmtShortDate, notifyReceiptsChanged, reasonChip, receiptTitle,
  type Candidate, type ChargeInfo, type ReceiptDetail,
} from '../lib/receipts';
import { formatMoney } from '@ledger/shared';

type Saving = null | string;

const chargeMoney = (n: number) => formatMoney(Math.abs(n), { kind: 'balance' }).text;

/** A tick or a cross beside what agrees or does not, in the clue chips under a charge. */
function Clue({ ok, children }: { ok: boolean | 'neutral'; children: ReactNode }) {
  const color = ok === 'neutral' ? 'var(--text-2)' : ok ? 'var(--positive)' : 'var(--warning)';
  return (
    <span className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[11.5px] font-semibold whitespace-nowrap"
      style={{ color, background: `color-mix(in srgb, ${color} 12%, transparent)` }}>
      {ok !== 'neutral' && <span aria-hidden="true">{ok ? '✓' : '!'}</span>}{children}
    </span>
  );
}

function dayWord(days: number | null): string {
  if (days === null) return 'Date';
  if (days === 0) return 'Date same day';
  const n = Math.abs(days);
  return `Date ${days > 0 ? '+' : '−'}${n} ${n === 1 ? 'day' : 'days'}`;
}

function CardClueChip({ clue, lastFour }: { clue: string; lastFour: string | null }) {
  if (clue === 'match') return <Clue ok>Card ····{lastFour}</Clue>;
  if (clue === 'conflict') return <Clue ok={false}>Different card</Clue>;
  if (clue === 'new') return <Clue ok="neutral">New card ····{lastFour}</Clue>;
  return <Clue ok="neutral">Card unknown</Clue>;
}

function ChargeLine({ charge }: { charge: ChargeInfo }) {
  return (
    <>
      <div className="text-[15px] font-bold text-content truncate">{charge.description}</div>
      <div className="text-[13px] text-content-3 truncate">{fmtShortDate(charge.date)} · {charge.accountName}{charge.accountLastFour ? ` ····${charge.accountLastFour}` : ''}</div>
    </>
  );
}

export default function ReceiptPage() {
  const { id: idParam } = useParams();
  const id = Number(idParam);
  const navigate = useNavigate();
  const { user, hasPermission } = useAuth();
  const { addToast } = useToast();
  const [r, setR] = useState<ReceiptDetail | null>(null);
  const [failed, setFailed] = useState<'missing' | 'error' | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [picked, setPicked] = useState<number | null>(null);
  const [saving, setSaving] = useState<Saving>(null);
  const [editing, setEditing] = useState(false);
  const [unmatchOpen, setUnmatchOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const canEdit = hasPermission('transactions.edit');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<{ data: ReceiptDetail }>(`/receipts/${id}`);
      setR(res.data);
      setFailed(null);
    } catch (e) { setFailed(e instanceof ApiError && e.status === 404 ? 'missing' : 'error'); }
  }, [id]);
  useEffect(() => { setR(null); setPicked(null); load(); }, [load]);

  // Candidates matter only while the receipt waits for a pick.
  const waitingForPick = !!r && !r.match && r.state === 'open';
  const readSettled = !!r && r.readStatus !== 'queued' && r.readStatus !== 'reading';
  useEffect(() => {
    if (!waitingForPick || !readSettled) { setCandidates([]); return; }
    let live = true;
    apiFetch<{ data: Candidate[] }>(`/receipts/${id}/candidates`).then((c) => { if (live) setCandidates(c.data); }).catch(() => {});
    return () => { live = false; };
  }, [id, waitingForPick, readSettled, r?.updatedAt]);

  // A receipt still being read refreshes itself until the reader is done.
  const reading = !!r && !readSettled;
  useEffect(() => {
    if (!reading) return;
    const t = window.setInterval(load, 3000);
    return () => window.clearInterval(t);
  }, [reading, load]);

  /** Resolves true only when the action succeeded, so a form or dialog stays open with what the person typed when it fails. */
  const run = async (label: string, fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setSaving(label);
    try { await fn(); await load(); notifyReceiptsChanged(); if (done) addToast(done); return true; }
    catch (e) { addToast(e instanceof ApiError ? e.message : 'That did not work. Try again.', 'error'); await load(); return false; }
    finally { setSaving(null); }
  };
  const patch = (body: Record<string, unknown>) => apiFetch(`/receipts/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
  const attach = (transactionId: number) => run('attach', () => apiFetch(`/receipts/${id}/match`, { method: 'POST', body: JSON.stringify({ transactionId }) }), 'Receipt attached');
  const unmatch = () => run('unmatch', () => apiFetch(`/receipts/${id}/unmatch`, { method: 'POST' }), 'Receipt unmatched')
    .then((ok) => { if (ok) setUnmatchOpen(false); });
  const remove = async () => {
    try {
      await apiFetch(`/receipts/${id}`, { method: 'DELETE' });
      notifyReceiptsChanged();
      addToast('Receipt deleted');
      navigate('/receipts', { replace: true });
    } catch (e) { addToast(e instanceof ApiError ? e.message : 'The receipt could not be deleted', 'error'); }
  };

  const fileInput = useRef<HTMLInputElement>(null);
  const addPictures = async (files: FileList | null) => {
    if (!files?.length) return;
    const form = new FormData();
    for (const f of files) form.append('files', f);
    await run('upload', () => apiFetch(`/receipts/${id}/files`, { method: 'POST', body: form }), 'Picture added. Reading it now.');
    if (fileInput.current) fileInput.current.value = '';
  };

  if (failed === 'missing') {
    return <div className="py-16 text-center"><div className="text-[17px] font-bold">This receipt is gone</div><Link to="/receipts" className="text-primary font-semibold text-sm">Back to Receipts</Link></div>;
  }
  if (failed === 'error' && !r) return <LoadError onRetry={load} />;
  if (!r) return <div className="py-16 flex justify-center"><Spinner /></div>;

  const title = receiptTitle(r);
  const amount = r.cardCharge ?? r.total;
  const details = [r.purchaseDate ? fmtLongDate(r.purchaseDate) : null, amount != null ? fmtReceiptMoney(amount) : null, r.cardLastFour ? `····${r.cardLastFour}` : null].filter(Boolean).join(' · ');
  // Until Ledger has any purchase details, as when it could not read the photos, the line names what was added and when (approved design).
  const subtitle = details || (r.files.length > 0 ? `${countFiles(r.files)} · added ${fmtAdded(r.createdAt)}` : '');
  const chip = reasonChip({ stage: r.stage, reason: r.reason, state: r.state });
  const mayDelete = r.uploadedBy === user?.id || hasPermission('transactions.delete');
  const pickedOk = picked !== null && candidates.some((c) => c.transactionId === picked);

  const handByHand = canEdit && <Button variant="outline" onClick={() => setSearchOpen(true)}>Match by hand</Button>;
  const paidCash = canEdit && <Button variant="outline" loading={saving === 'cash'} onClick={() => run('cash', () => patch({ state: 'cash' }), 'Marked as paid in cash')}>Paid cash</Button>;
  const setAside = canEdit && <Button variant="outline" loading={saving === 'aside'} onClick={() => run('aside', () => patch({ state: 'aside' }), 'Receipt set aside')}>Set aside</Button>;

  let status: ReactNode;
  if (r.match) {
    const c = r.match.clues;
    const t = r.match.transaction;
    status = (
      <Card>
        <CardHeader title="Matched" divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 flex flex-col gap-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">{t ? <ChargeLine charge={t} /> : <div className="text-sm text-content-3">The charge is no longer in Ledger</div>}</div>
            {t && <div className="text-[15px] font-bold tabular-nums">{chargeMoney(t.amount)}</div>}
          </div>
          {c && (
            <div className="flex flex-wrap gap-1.5">
              <Clue ok={c.amount === 'match'}>{c.amount === 'match' ? `Amount ${fmtReceiptMoney(amount)}` : `Amount differs by ${fmtReceiptMoney(c.amountDifference)}`}</Clue>
              <Clue ok={c.dateDays === null ? 'neutral' : Math.abs(c.dateDays) <= 3}>{dayWord(c.dateDays)}</Clue>
              <CardClueChip clue={r.match.card?.clue ?? c.card} lastFour={r.cardLastFour} />
              {c.store && <Clue ok>Store</Clue>}
            </div>
          )}
          {c?.noted && <p className="text-[12.5px] text-content-3 m-0 leading-snug">Ledger learned that card ····{c.noted.lastFour} belongs to {c.noted.accountName}. Unmatching forgets that.</p>}
          {canEdit && (
            <div className="flex flex-wrap gap-2.5">
              <Button variant="outline" onClick={() => setUnmatchOpen(true)}>Change match</Button>
              <Button variant="danger" onClick={() => setUnmatchOpen(true)}>Unmatch</Button>
            </div>
          )}
        </div>
      </Card>
    );
  } else if (r.state === 'cash' || r.state === 'aside') {
    status = (
      <Card>
        <CardHeader title={r.state === 'cash' ? 'Paid cash' : 'Set aside'} divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 flex flex-col gap-3">
          <p className="text-sm text-content-2 m-0 leading-snug">
            {r.state === 'cash'
              ? 'This receipt was paid in cash, so Ledger will not look for a bank charge. It stays here for your records.'
              : 'Ledger will not look for a bank charge for this receipt. Bring it back if you change your mind.'}
          </p>
          {canEdit && <div className="flex flex-wrap gap-2.5">
            <Button variant="outline" loading={saving === 'open'} onClick={() => run('open', () => patch({ state: 'open' }), 'Receipt brought back')}>Bring back</Button>
            {r.state === 'cash' && setAside}
          </div>}
        </div>
      </Card>
    );
  } else if (reading) {
    status = (
      <Card><CardHeader title="Reading this receipt" divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 text-sm text-content-2 leading-snug">Ledger is reading the picture. This page updates when it is done.</div></Card>
    );
  } else if (r.reason === 'unreadable') {
    status = (
      <Card><CardHeader title="Couldn’t read this photo" divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 flex flex-col gap-3">
          <p className="text-sm text-content-2 m-0 leading-snug">Ledger could not find a total or date. Type what the receipt says, add a clearer photo, or read it again.</p>
          {canEdit && (
            <div className="flex flex-wrap gap-2.5">
              <Button onClick={() => setEditing(true)}>Type the details</Button>
              <Button variant="outline" onClick={() => fileInput.current?.click()} loading={saving === 'upload'}>Add another photo</Button>
              <Button variant="outline" loading={saving === 'reread'} onClick={() => run('reread', () => apiFetch(`/receipts/${id}/reread`, { method: 'POST' }))}>Read again</Button>
              {setAside}
            </div>
          )}
        </div>
      </Card>
    );
  } else if (r.reason === 'pick' || (r.reason === 'possible_duplicate' && candidates.length)) {
    const many = candidates.length > 1;
    status = (
      <Card>
        <CardHeader title={many ? 'Pick the charge' : 'A charge fits'} divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 flex flex-col gap-3">
          {r.possibleDuplicateOf && <InlineNotification type="warning" message={<>This looks like the same purchase as <Link to={`/receipts/${r.possibleDuplicateOf}`} className="underline">another receipt</Link>. Attach only one of them, or set one aside.</>} />}
          <p className="text-sm text-content-2 m-0 leading-snug">
            {many ? 'More than one charge fits. Ledger never guesses between them, so it’s your pick.' : 'This charge fits the receipt. Ledger attaches nothing until you say so.'}
          </p>
          <div role="radiogroup" aria-label="Charges that fit" className="flex flex-col gap-2.5">
            {candidates.map((c) => {
              const on = picked === c.transactionId;
              return (
                <button key={c.transactionId} type="button" role="radio" aria-checked={on} disabled={!canEdit} onClick={() => setPicked(c.transactionId)}
                  className={`text-left rounded-[12px] border p-3.5 flex gap-3 ${on ? 'border-primary bg-primary/5' : 'border-line-strong bg-surface hover:bg-surface-2/60'}`}>
                  <span aria-hidden="true" className="mt-1 w-[18px] h-[18px] shrink-0 rounded-full border-[1.5px] flex items-center justify-center" style={{ borderColor: on ? 'var(--primary)' : 'var(--line-strong)' }}>
                    {on && <span className="w-2.5 h-2.5 rounded-full bg-primary" />}
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="flex items-start justify-between gap-3">
                      <span className="min-w-0">{c.charge ? <ChargeLine charge={c.charge} /> : <span className="text-sm">Charge {c.transactionId}</span>}</span>
                      <span className="text-[15px] font-bold tabular-nums">{chargeMoney(c.amount)}</span>
                    </span>
                    <span className="flex flex-wrap gap-1.5 mt-2">
                      <Clue ok={!c.tipSuggestion && !c.adjusted}>{c.tipSuggestion ? 'Amount with tip' : c.adjusted ? 'Amount near' : `Amount ${fmtReceiptMoney(c.amount)}`}</Clue>
                      <Clue ok={r.purchaseDate ? Math.abs(daysBetween(r.purchaseDate, c.date)) <= 3 : 'neutral'}>{dayWord(r.purchaseDate ? daysBetween(r.purchaseDate, c.date) : null)}</Clue>
                      <CardClueChip clue={c.card} lastFour={r.cardLastFour} />
                      {c.store && <Clue ok>Store</Clue>}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          {canEdit && (
            <div className="flex flex-wrap gap-2.5 items-center">
              <Button disabled={!pickedOk} loading={saving === 'attach'} onClick={() => attach(picked!)}>Attach to this charge</Button>
              <Button variant="outline" onClick={() => setSearchOpen(true)}>Search other transactions</Button>
              {r.possibleDuplicateOf ? setAside : null}
            </div>
          )}
          <p className="text-[12.5px] text-content-3 m-0 leading-snug">Attaching also teaches Ledger which account the card digits on this receipt belong to, so the next receipt with them is easier to place.</p>
        </div>
      </Card>
    );
  } else {
    const text: Record<string, { title: string; body: string }> = {
      paid_cash: { title: 'Paid cash?', body: 'This receipt shows a cash payment, so there will be no bank charge. Mark it paid cash, or match it by hand if a card paid.' },
      not_card: { title: 'Not a card payment', body: 'This receipt was paid another way, so Ledger will not look for a card charge. Match it by hand if you know the charge.' },
      split_tender: { title: 'Check how it was paid', body: 'Ledger could not tell how this receipt was paid. If a card paid, match it by hand to that charge. If it was cash or another way, mark it paid cash or set it aside.' },
      possible_duplicate: { title: 'Possible duplicate', body: 'This looks like the same purchase as another receipt. Set one aside, or match it by hand.' },
      no_charge_yet: { title: 'No charge in 14 days', body: 'No posted charge fits this receipt yet. Ledger keeps looking for 60 days; you can also search for the charge yourself.' },
    };
    const waitingBank = r.reason === 'waiting_for_bank';
    const t = text[r.reason ?? ''];
    status = (
      <Card>
        <CardHeader title={waitingBank ? 'Waiting for the bank' : t?.title ?? 'Needs you'} divider actions={<StatusChip chip={chip} />} />
        <div className="px-4 md:px-6 py-5 flex flex-col gap-3">
          <InlineNotification type={waitingBank ? 'info' : 'warning'} message={waitingBank
            ? <><strong>No posted charge for {fmtReceiptMoney(amount)} yet.</strong> Banks usually post 1 to 3 days after you pay. Ledger looks again after every sync and checks charges from a day before to five days after {r.purchaseDate ? fmtShortDate(r.purchaseDate) : 'the purchase'}.</>
            : t?.body ?? 'Ledger needs you to look at this receipt.'} />
          {canEdit && <div className="flex flex-wrap gap-2.5">{paidCash}{setAside}{handByHand}</div>}
        </div>
      </Card>
    );
  }

  const readRows: [string, ReactNode][] = [
    ['Store', r.storeName ?? '—'],
    ['Date', r.purchaseDate ? fmtLongDate(r.purchaseDate) : '—'],
    ['Total', <>{fmtReceiptMoney(r.total)}{r.cardCharge != null && r.cardCharge !== r.total && <Caption className="inline ml-2 normal-case">Card charge {fmtReceiptMoney(r.cardCharge)}</Caption>}</>],
    ['Card', r.cardLastFour ? `····${r.cardLastFour}` : '—'],
    ['Tax', fmtReceiptMoney(r.tax)],
  ];
  if (r.tip != null) readRows.push(['Tip', fmtReceiptMoney(r.tip)]);

  return (
    <div>
      <MobileBar title={title} back="/receipts" />
      <Link to="/receipts" className="max-md:hidden inline-flex items-center gap-1 text-[13px] font-semibold text-content-2 hover:text-content mb-3">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>Receipts
      </Link>
      <div className="mb-5">
        <div className="max-md:hidden"><PageTitle>{title}</PageTitle></div>
        {subtitle && <div className="text-[13px] text-content-3 mt-1">{subtitle}</div>}
      </div>
      <input ref={fileInput} type="file" accept="image/*,application/pdf,.heic,.heif" multiple hidden onChange={(e) => addPictures(e.target.files)} />

      <div className="grid gap-6 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] items-start">
        <div>
          <ReceiptViewer receiptId={r.id} files={r.files} title={title} />
          <div className="text-[12.5px] text-content-3 mt-3">Added {fmtAdded(r.createdAt)}</div>
          {mayDelete && (
            <div className="mt-3"><ConfirmDeleteButton label="Delete receipt" confirmLabel="Delete for good?" onConfirm={remove} /></div>
          )}
        </div>

        <div className="flex flex-col gap-5">
          {/* While a correction is open the status card steps aside (as in the approved design), so nothing
              attaches or changes state against details that are about to change. */}
          {!editing && status}

          <Card>
            {editing ? (
              <EditFields r={r} onCancel={() => setEditing(false)} onSave={async (body) => { if (await run('save', () => patch(body), 'Receipt updated')) setEditing(false); }} saving={saving === 'save'} />
            ) : (
              <>
                <CardHeader title="What Ledger read" divider actions={canEdit && <Button variant="outline" size="row" onClick={() => setEditing(true)}>Correct</Button>} />
                <dl className="m-0 px-4 md:px-6 py-2">
                  {readRows.map(([k, v]) => (
                    <div key={k} className="flex items-center gap-4 py-3 border-b border-line last:border-b-0 text-sm">
                      <dt className="w-24 shrink-0 text-[12.5px] text-content-3">{k}</dt>
                      <dd className="m-0 text-content font-medium tabular-nums">{v}</dd>
                    </div>
                  ))}
                  {r.readError && <div className="py-3 text-[12.5px] text-content-3">{r.readError}</div>}
                </dl>
              </>
            )}
          </Card>

          <Card>
            <CardHeader title="Items" meta={r.items.length ? `${r.items.length} read` : undefined} divider />
            {r.items.length === 0 ? (
              <div className="px-4 md:px-6 py-6 text-sm text-content-3">Ledger did not read separate items from this receipt.</div>
            ) : (
              <ul className="list-none m-0 px-4 md:px-6 py-1">
                {r.items.map((i) => (
                  <li key={i.id} className="flex items-center justify-between gap-3 py-3 border-b border-line last:border-b-0 text-sm">
                    <span className="min-w-0 truncate text-content font-medium">
                      {i.quantity && i.quantity !== 1 ? `${i.quantity} × ` : ''}{i.description}
                      {i.taxed && <span className="ml-2 align-middle font-mono text-[10.5px] border border-line-strong rounded px-1 text-content-3" title="The receipt marks this item as taxed">T</span>}
                    </span>
                    <span className="tabular-nums font-semibold">{fmtReceiptMoney(i.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <ResponsiveModal isOpen={unmatchOpen} onClose={() => setUnmatchOpen(false)} title="Unmatch this receipt?"
        footer={(
          <div className="flex items-center gap-2.5">
            <Button variant="secondary" className="flex-1" onClick={() => setUnmatchOpen(false)}>Keep match</Button>
            <Button className="flex-1" loading={saving === 'unmatch'} onClick={unmatch}>Unmatch and pick again</Button>
          </div>
        )}>
        <p className="text-sm text-content-2 m-0 leading-relaxed">
          The receipt goes back to the inbox and the charge keeps everything you set on it. Ledger forgets the card digits this match taught it, then shows the charges that fit so you can pick again.
        </p>
      </ResponsiveModal>

      <SearchModal open={searchOpen} onClose={() => setSearchOpen(false)} onPick={(tid) => { setSearchOpen(false); attach(tid); }} />
    </div>
  );
}

function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86_400_000);
}

function EditFields({ r, onCancel, onSave, saving }: { r: ReceiptDetail; onCancel: () => void; onSave: (body: Record<string, unknown>) => Promise<void>; saving: boolean }) {
  const [store, setStore] = useState(r.storeName ?? '');
  const [date, setDate] = useState(r.purchaseDate ?? '');
  const [total, setTotal] = useState(r.total != null ? String(r.total) : '');
  const [card, setCard] = useState(r.cardLastFour ?? '');
  const [tax, setTax] = useState(r.tax != null ? String(r.tax) : '');
  const cardOk = card === '' || /^\d{4}$/.test(card);
  const submit = () => {
    const num = (s: string) => (s.trim() === '' ? null : parseFloat(s));
    // Only what the person changed is sent, so untouched values keep their reading source.
    const body: Record<string, unknown> = {};
    if (store.trim() !== (r.storeName ?? '')) body.storeName = store.trim() || null;
    if (date !== (r.purchaseDate ?? '')) body.purchaseDate = date || null;
    if (num(total) !== r.total) body.total = num(total);
    if (card !== (r.cardLastFour ?? '')) body.cardLastFour = card || null;
    if (num(tax) !== r.tax) body.tax = num(tax);
    return onSave(body);
  };
  const row = (label: string, field: ReactNode) => (
    <label className="flex items-center gap-4 py-2 text-sm"><span className="w-24 shrink-0 text-[12.5px] text-content-3">{label}</span><span className="flex-1">{field}</span></label>
  );
  return (
    <>
      <CardHeader title="What Ledger read" divider actions={<>
        <Button variant="outline" size="row" onClick={onCancel}>Cancel</Button>
        <Button size="row" loading={saving} disabled={!cardOk} onClick={submit}>{saving ? 'Saving…' : 'Save'}</Button>
      </>} />
      <div className="px-4 md:px-6 pt-3 pb-5">
        {row('Store', <input className={inputCls} value={store} onChange={(e) => setStore(e.target.value)} />)}
        {row('Date', <input className={inputCls} type="date" value={date} onChange={(e) => setDate(e.target.value)} />)}
        {row('Total', <CurrencyInput value={total} onChange={setTotal} className={inputCls} />)}
        {row('Card', <input className={inputCls} inputMode="numeric" maxLength={4} placeholder="Last four digits" value={card} aria-invalid={!cardOk} onChange={(e) => setCard(e.target.value.replace(/\D/g, ''))} />)}
        {row('Tax', <CurrencyInput value={tax} onChange={setTax} className={inputCls} />)}
        <InlineNotification type="info" className="mt-3" message="Changing the total or card re-checks the charges that fit. A match you set by hand stays until you unmatch it." />
      </div>
    </>
  );
}

interface FoundTxn { id: number; date: string; description: string; amount: number; account: { name: string; lastFour?: string | null } }

/** Look for a charge by hand, when the likely ones are not the right one or there are none yet. */
function SearchModal({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (transactionId: number) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<FoundTxn[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    const t = window.setTimeout(() => {
      apiFetch<{ data: FoundTxn[] }>(`/transactions?limit=20${q.trim() ? `&search=${encodeURIComponent(q.trim())}` : ''}`)
        .then((res) => { if (live) setFound(res.data); }).catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; window.clearTimeout(t); };
  }, [open, q]);
  return (
    <ResponsiveModal isOpen={open} onClose={onClose} title="Search other transactions" description="Pick the charge this receipt belongs to.">
      <input autoFocus type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Store, amount or date" aria-label="Search transactions" className={`${inputCls} mb-3`} />
      <ul className="list-none m-0 p-0 flex flex-col">
        {found === null && <li className="py-6 flex justify-center"><Spinner /></li>}
        {found?.length === 0 && <li className="py-6 text-center text-sm text-content-3">No transactions found.</li>}
        {found?.map((t) => (
          <li key={t.id}>
            <button type="button" onClick={() => onPick(t.id)} className="w-full text-left flex items-center justify-between gap-3 py-3 px-1 border-b border-line hover:bg-surface-2/60">
              <span className="min-w-0">
                <span className="block text-[15px] font-semibold text-content truncate">{t.description}</span>
                <span className="block text-[12.5px] text-content-3 truncate">{fmtShortDate(t.date)} · {t.account.name}</span>
              </span>
              <span className="tabular-nums font-bold text-[15px]">{chargeMoney(t.amount)}</span>
            </button>
          </li>
        ))}
      </ul>
    </ResponsiveModal>
  );
}
