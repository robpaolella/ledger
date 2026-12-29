import { useState, useEffect, useCallback, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../lib/api';
import Spinner from '../components/Spinner';
import Button from '../components/Button';
import BottomSheet from '../components/BottomSheet';
import { reviewSheetMeta } from '../lib/reviewSheetMeta';
import ResponsiveModal from '../components/ResponsiveModal';
import { VendorAvatar } from '../components/primitives';
import { ownerColor, initOwnerSlots } from '../components/badges';
import PageHeader from '../components/PageHeader';
import { ListRow } from '../components/ListRow';
import { useIsMobile } from '../hooks/useIsMobile';
import { useDialogLayer } from '../hooks/useDialogLayer';
import { formatMoney } from '@ledger/shared';
import { Money } from '../components/Money';
import LoadError from '../components/LoadError';
import { loadState } from '../lib/loadState';
import { approveAllText } from '../lib/approveAll';
import { getCategoryEmoji, useCategoryEmojis } from '../lib/categoryMeta';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import RefundSection from '../components/RefundSection';

interface Txn {
  id: number; date: string; description: string; amount: number;
  merchant: { id: number; name: string; logoUrl?: string | null } | null;
  account: { id: number; name: string; lastFour: string | null; logoUrl?: string | null; color?: string | null };
  category: { id: number; groupName: string; subName: string; displayName: string; type: string } | null;
}
interface ReviewRow {
  reviewId: number; reason: string; note: string | null;
  /** Server's own verdict (no category, splits or linked transfer): Approve all leaves these open. */
  needsCategory: boolean;
  assignee: { id: number; displayName: string } | null;
  transaction: Txn;
}
interface DetailTxn extends Txn {
  note: string | null;
  needsReview?: boolean;
  review?: { status: string; reason: string; note: string | null; assignee: { id: number; displayName: string } | null } | null;
}
interface HUser { id: number; displayName: string }
interface Category { id: number; group_name: string; sub_name: string; display_name: string; type: string }
type DateFilter = 'all' | '7' | '30' | 'month' | 'older';

const DATE_DEFS: [DateFilter, string][] = [['all', 'All dates'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['month', 'This month'], ['older', 'Older than 30 days']];
const REASON_LABEL: Record<string, string> = { auto_uncategorized: 'Uncategorized merchant', auto_low_confidence: 'Low-confidence category', manual: 'Marked to review', possible_refund: 'Possible refund' };
const AV_COLOR: Record<string, string> = {
  A: '--c-orange', J: '--c-violet', M: '--c-amber', C: '--c-blue', H: '--c-amber', D: '--c-violet',
  N: '--c-teal', L: '--c-teal', S: '--c-amber', W: '--c-blue', V: '--c-blue', B: '--c-violet',
  I: '--c-rose', P: '--c-green', K: '--c-amber', U: '--c-indigo', F: '--c-fuchsia', G: '--c-green', T: '--c-rose',
};
const initialOf = (s: string) => (s.trim()[0] || '?').toUpperCase();
const colorVar = (s: string) => `var(${AV_COLOR[initialOf(s)] || '--c-blue'})`;
/** Sentinel id for the "Unassigned" bucket in the Users filter. */
const UNASSIGNED = 0;
const FOCUS_RING = 'outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';
/** The button that opened a row's picker: the one beside the picker in its cell. */
const pickerOpener = (inside: Element) =>
  inside.closest('[data-row-picker]')?.parentElement?.querySelector<HTMLElement>(':scope > button') ?? null;
/** Escape closes a row's picker and hands focus back to the button that opened it. */
const closeOnEscape = (e: ReactKeyboardEvent<HTMLDivElement>, close: () => void) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  close();
  pickerOpener(e.currentTarget)?.focus();
};
const reviewRowEl = (id: number | null) => (id == null ? null : document.querySelector<HTMLElement>(`[data-review-row="${id}"]`));
const tint = (v: string) => `color-mix(in srgb, ${v} 16%, transparent)`;
const parseDate = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const isYmd = (v: string | null): v is string => {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number); const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
};
const toPeriod = (from: string | null, to: string | null) => (isYmd(from) && isYmd(to) && from <= to ? { from, to } : null);
const friendlyDate = (ymd: string) => parseDate(ymd).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

function Avatar({ seed, color, size = 24, font = 11 }: { seed: string; color?: string; size?: number; font?: number }) {
  const c = color ?? colorVar(seed);
  return <span className="flex-none rounded-full inline-flex items-center justify-center font-bold" style={{ width: size, height: size, fontSize: font, background: tint(c), color: c }}>{initialOf(seed)}</span>;
}

/** Phones: the controls keep their full labels and wrap onto a second 44px row when they don't fit. Desktop: the header lays the controls out itself. */
function ToolbarRow({ phone, children }: { phone: boolean; children: ReactNode }) {
  return phone ? <div className="flex items-center flex-wrap gap-2 w-full">{children}</div> : <>{children}</>;
}

export default function ReviewsPage() {
  const isMobile = useIsMobile();
  const { user, hasPermission } = useAuth();
  const canEdit = hasPermission('transactions.edit');
  const { addToast } = useToast();
  useCategoryEmojis(); // re-render when stored category emojis load/change
  const [searchParams, setSearchParams] = useSearchParams();

  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [openTotal, setOpenTotal] = useState(0); // server-side open count (the list itself is capped)
  const [users, setUsers] = useState<HUser[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loaded, setLoaded] = useState(false); // the list on screen is a real answer for the current period
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);

  // ?from=YYYY-MM-DD&to=YYYY-MM-DD — an inclusive period from a link (Budget, Reports, Dashboard).
  // Both must be real dates with from <= to; anything else is ignored and the usual view shows.
  const fromParam = searchParams.get('from');
  const toParam = searchParams.get('to');
  const period = toPeriod(fromParam, toParam);
  const periodFrom = period?.from; const periodTo = period?.to;
  const clearPeriod = () => setSearchParams((p) => { const n = new URLSearchParams(p); n.delete('from'); n.delete('to'); return n; }, { replace: true });
  const [dateFilter, setDateFilter] = useState<DateFilter>('all');
  // ?assignee=<id> | me | unassigned — deep links from the dashboard card + notifications.
  const assigneeParam = searchParams.get('assignee');
  const paramToUsers = useCallback((raw: string | null): Set<number> => {
    if (!raw) return new Set();
    if (raw === 'me') return user ? new Set([user.id]) : new Set();
    if (raw === 'unassigned') return new Set([UNASSIGNED]);
    return !isNaN(Number(raw)) ? new Set([Number(raw)]) : new Set();
  }, [user]);
  const [selUsers, setSelUsers] = useState<Set<number>>(() => paramToUsers(assigneeParam));
  useEffect(() => { setSelUsers(paramToUsers(assigneeParam)); }, [assigneeParam, paramToUsers]);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [menu, setMenu] = useState<'date' | 'users' | null>(null);
  const [editAssign, setEditAssign] = useState<number | null>(null);
  const [editCat, setEditCat] = useState<number | null>(null); // txnId whose inline category picker is open
  const [catSearch, setCatSearch] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);

  // in-page detail panel
  const [detail, setDetail] = useState<DetailTxn | null>(null);
  const [detailNote, setDetailNote] = useState('');
  const [detailReviewNote, setDetailReviewNote] = useState('');

  // Desktop drawer as a dialog: focus moves in, Tab stays inside, and focus returns to its row.
  const drawerRef = useRef<HTMLDivElement>(null);
  useDialogLayer(drawerRef, detail !== null && !isMobile, () => setDetail(null));

  // Keyboard place in the desktop list. A row that leaves (categorized or marked reviewed)
  // takes the focused control with it, so focus moves to the row that took its place.
  const placeRef = useRef<{ id: number; next: number | null } | null>(null);
  const notePlace = (id: number) => {
    const ids = [...document.querySelectorAll<HTMLElement>('[data-review-row]')].map((el) => Number(el.dataset.reviewRow));
    const i = ids.indexOf(id);
    placeRef.current = { id, next: ids[i + 1] ?? ids[i - 1] ?? null };
  };

  const closeAll = useCallback(() => { setMenu(null); setEditAssign(null); setEditCat(null); }, []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { if (detail) setDetail(null); else closeAll(); } };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [closeAll, detail]);
  const detailOpen = detail !== null;
  useEffect(() => {
    const place = placeRef.current;
    if (!place || detailOpen) return;
    placeRef.current = null;
    // Only when the row went and took focus with it; never pull focus from where the person
    // moved on to.
    if (reviewRowEl(place.id) || (document.activeElement && document.activeElement !== document.body)) return;
    reviewRowEl(place.next)?.focus();
  }, [rows, detailOpen]);
  // Mark reviewed inside the open transaction removes its own button once the reviewed
  // transaction reloads; focus then stays in that window instead of falling to the page.
  const reviewedFrom = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const dialog = reviewedFrom.current;
    if (!dialog || !detail || detail.needsReview) return;
    reviewedFrom.current = null;
    if (dialog.isConnected && (!document.activeElement || document.activeElement === document.body)) dialog.querySelector<HTMLElement>('button')?.focus();
  }, [detail]);

  const loadSeqRef = useRef(0);
  const loadedRef = useRef(false);
  loadedRef.current = loaded;
  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) { setLoaded(false); setFailed(false); } else setRefreshing(true);
    const seq = ++loadSeqRef.current; // drop out-of-order responses so a stale list can't resurrect removed rows
    try {
      const res = await apiFetch<{ data: ReviewRow[]; total: number }>(`/reviews?status=open&limit=500${periodFrom && periodTo ? `&from=${periodFrom}&to=${periodTo}` : ''}`);
      if (seq === loadSeqRef.current) { setRows(res.data); setOpenTotal(res.total ?? res.data.length); setLoaded(true); setFailed(false); }
    } catch {
      if (seq !== loadSeqRef.current) return;
      // With nothing to show, the page's own "Try again" card says it; a refresh behind a list gets a toast.
      if (opts?.silent && loadedRef.current) addToast('Failed to load reviews', 'error'); else setFailed(true);
    }
    finally { setRefreshing(false); }
  }, [addToast, periodFrom, periodTo]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    apiFetch<{ data: { id: number; display_name: string }[] }>('/users').then((r) => { initOwnerSlots(r.data.map((u) => u.id)); setUsers(r.data.map((u) => ({ id: u.id, displayName: u.display_name }))); }).catch(() => {});
    apiFetch<{ data: Category[] }>('/categories').then((r) => setCategories(r.data)).catch(() => {});
  }, []);

  const notifyChanged = () => window.dispatchEvent(new CustomEvent('reviews-changed'));

  // ---- filters ----
  const passDate = useCallback((ymd: string) => {
    if (dateFilter === 'all') return true;
    // Presets are whole days: compare against local midnight so a transaction
    // dated exactly N days ago stays in "Last N days" all day.
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const d = parseDate(ymd); const ts = d.getTime(); const DAY = 86400000;
    if (dateFilter === '7') return ts >= now.getTime() - 7 * DAY;
    if (dateFilter === '30') return ts >= now.getTime() - 30 * DAY;
    if (dateFilter === 'older') return ts < now.getTime() - 30 * DAY;
    if (dateFilter === 'month') return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    return true;
  }, [dateFilter]);
  const q = search.trim().toLowerCase();
  const passSearch = (r: ReviewRow) => !q || (r.transaction.merchant?.name || r.transaction.description).toLowerCase().includes(q) || (r.transaction.category?.subName ?? '').toLowerCase().includes(q);
  const passUser = (r: ReviewRow) => selUsers.size === 0 || (r.assignee ? selUsers.has(r.assignee.id) : selUsers.has(UNASSIGNED));

  const shown = rows.filter((r) => passDate(r.transaction.date) && passUser(r) && passSearch(r));
  const anyFilter = period !== null || dateFilter !== 'all' || selUsers.size > 0 || q !== '';
  const approveText = approveAllText(shown.map((r) => ({ categorized: !r.needsCategory, asking: r.reason === 'possible_refund' })));
  const shownTotal = shown.reduce((s, r) => s + Math.abs(r.transaction.amount), 0);
  const userCount = useMemo(() => { const m = new Map<number, number>(); for (const r of rows) { const k = r.assignee?.id ?? UNASSIGNED; m.set(k, (m.get(k) ?? 0) + 1); } return m; }, [rows]);
  const unassignedCount = userCount.get(UNASSIGNED) ?? 0;
  const groups = useMemo(() => {
    const by = new Map<string, ReviewRow[]>();
    for (const r of shown) { const k = r.transaction.date; if (!by.has(k)) by.set(k, []); by.get(k)!.push(r); }
    return [...by.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([date, rs]) => ({ date, header: friendlyDate(date), rows: rs }));
  }, [shown]);
  const catGroups = useMemo(() => {
    const g = new Map<string, Category[]>();
    for (const c of categories) { if (!g.has(c.group_name)) g.set(c.group_name, []); g.get(c.group_name)!.push(c); }
    return [...g.entries()];
  }, [categories]);
  const catMatches = useMemo(() => {
    const s = catSearch.trim().toLowerCase();
    return s ? categories.filter((c) => c.sub_name.toLowerCase().includes(s) || c.group_name.toLowerCase().includes(s)) : categories;
  }, [categories, catSearch]);

  // ---- mutations ----
  // Optimistic in-place updates: the grouped list must never unmount wholesale (the shell
  // scroll container clamps scrollTop to 0 when it does). Patch rows locally; on API failure
  // reconcile with a silent reload (server is source of truth — a whole-list snapshot rollback
  // would clobber other in-flight optimistic updates).
  // A category-only change is a relabel: keep account/date/description/amount, omit note
  // so the server preserves it. Changing the category resolves the open review server-side.
  const setTxnCategory = async (base: Txn, categoryId: number) => {
    setEditCat(null); setCatSearch('');
    setRows((rs) => rs.filter((r) => r.transaction.id !== base.id));
    const cat = categories.find((c) => c.id === categoryId);
    if (cat) setDetail((d) => (d && d.id === base.id ? { ...d, category: { id: cat.id, groupName: cat.group_name, subName: cat.sub_name, displayName: cat.display_name, type: cat.type } } : d));
    try {
      await apiFetch(`/transactions/${base.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: base.account.id, date: base.date, description: base.description, amount: base.amount, categoryId }) });
      notifyChanged(); load({ silent: true });
      if (detail && detail.id === base.id) await refetchDetail(base.id);
    } catch {
      load({ silent: true });
      if (detail && detail.id === base.id) refetchDetail(base.id); // undo the optimistic detail patch
      addToast('Failed to set category', 'error');
    }
  };
  const resolve = async (ids: number[]) => {
    if (busy || ids.length === 0) return;
    setBusy(true);
    // No optimistic removal: the server may keep uncategorized rows, and hiding them
    // before the reply made them vanish and reappear. The reload drops the cleared ones.
    try {
      const res = await apiFetch<{ data: { resolved: number; needsCategory: number } }>('/reviews/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ids.length === 1 ? { transactionId: ids[0] } : { transactionIds: ids }) });
      notifyChanged(); load({ silent: true });
      const { resolved, needsCategory } = res.data;
      if (needsCategory > 0) addToast(`Marked ${resolved} reviewed. ${needsCategory} still ${needsCategory === 1 ? 'needs' : 'need'} a category.`);
      if (detail && ids.includes(detail.id)) await refetchDetail(detail.id);
    } catch (err) {
      load({ silent: true });
      // A 400 carries the server's plain-English reason (e.g. choose a category first).
      addToast(err instanceof ApiError && err.status === 400 ? err.message : 'Failed to approve', 'error');
    }
    finally { setBusy(false); }
  };
  const reassign = async (txnId: number, assigneeId: number) => {
    setEditAssign(null);
    const nextAssignee = users.find((u) => u.id === assigneeId);
    if (nextAssignee) {
      setRows((rs) => rs.map((r) => (r.transaction.id === txnId ? { ...r, assignee: nextAssignee } : r)));
      setDetail((d) => (d && d.id === txnId && d.review ? { ...d, review: { ...d.review, assignee: nextAssignee } } : d));
    }
    try {
      await apiFetch(`/reviews/${txnId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assigneeId }) });
      notifyChanged(); load({ silent: true });
      if (detail && detail.id === txnId) await refetchDetail(txnId);
    } catch {
      load({ silent: true });
      if (detail && detail.id === txnId) refetchDetail(txnId); // undo the optimistic detail patch
      addToast('Failed to reassign', 'error');
    }
  };
  const saveReviewNote = async (txnId: number, note: string) => {
    setRows((rs) => rs.map((r) => (r.transaction.id === txnId ? { ...r, note } : r)));
    try { await apiFetch(`/reviews/${txnId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note }) }); }
    catch { load({ silent: true }); addToast('Failed to save note', 'error'); }
  };
  const saveTxnNote = async (base: DetailTxn, note: string) => {
    try {
      await apiFetch(`/transactions/${base.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: base.account.id, date: base.date, description: base.description, amount: base.amount, ...(base.category ? { categoryId: base.category.id } : {}), note }) });
    } catch { addToast('Failed to save note', 'error'); }
  };

  const refetchDetail = async (id: number) => {
    try {
      const r = await apiFetch<{ data: DetailTxn }>(`/transactions/${id}`);
      setDetail(r.data); setDetailNote(r.data.note ?? ''); setDetailReviewNote(r.data.review?.note ?? '');
    } catch { /* leave panel */ }
  };
  const openPanel = (id: number) => { notePlace(id); setDetail({ id } as DetailTxn); refetchDetail(id); };

  const resetFilters = () => { clearPeriod(); setDateFilter('all'); setSelUsers(new Set()); setSearch(''); setSearchOpen(false); };
  const periodLabel = period ? `${parseDate(period.from).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} – ${parseDate(period.to).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : '';
  const dateLabel = period ? periodLabel : dateFilter === 'all' ? 'Date' : DATE_DEFS.find(([v]) => v === dateFilter)![1];
  const usersLabel = selUsers.size === 1
    ? (selUsers.has(UNASSIGNED) ? 'Unassigned' : (users.find((u) => selUsers.has(u.id))?.displayName ?? 'Users'))
    : 'Users';
  // One overlay at a time: opening a header menu closes any row popover.
  const toggleMenu = (which: 'date' | 'users') => { setEditAssign(null); setEditCat(null); setMenu((m) => (m === which ? null : which)); };
  const ctrl = 'tap-grow h-10 flex items-center gap-2 rounded-[11px] bg-surface border text-sm font-semibold whitespace-nowrap';
  const anyOverlay = menu !== null || editAssign !== null || editCat !== null;

  const state = loadState({ hasData: loaded, failed });

  return (
    <div>
      {/* top bar */}
      <PageHeader className="!mb-0" title="Review" left={!isMobile && (
          <span className="inline-flex items-center gap-1.5 h-[26px] px-[11px] rounded-full text-[12px] font-bold" style={{ background: 'color-mix(in srgb, var(--warning) 15%, transparent)', color: 'var(--warning)' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></svg>
            {loaded ? openTotal : '–'} to review
          </span>
        )} right={<ToolbarRow phone={isMobile}>
          {searchOpen ? (
            <div className="tap-grow h-10 max-md:flex-1 max-md:min-w-0 flex items-center gap-2 rounded-[11px] bg-surface border border-line-strong px-3">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
              <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setSearchOpen(false); } }} placeholder="Search…" className="w-40 max-md:w-auto flex-1 min-w-0 bg-transparent outline-none text-sm text-content" />
              <button onClick={() => { setSearch(''); setSearchOpen(false); }} aria-label="Close search" className="tap-grow-sq flex items-center justify-center text-content-3 hover:text-content"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg></button>
            </div>
          ) : (
            <button onClick={() => setSearchOpen(true)} aria-label="Search" title="Search" className="tap-grow-sq w-10 h-10 flex-none flex items-center justify-center rounded-[11px] bg-surface border border-line-strong text-content-2"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg></button>
          )}
          {!(isMobile && searchOpen) && <>
          {/* date filter */}
          <div className="relative max-md:static min-w-0">
            <button onClick={() => toggleMenu('date')} className={`${ctrl} px-3.5 max-md:px-3 max-md:max-w-full`} style={{ borderColor: menu === 'date' ? 'var(--primary)' : 'var(--line-strong)' }}>
              <svg className="max-md:hidden" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" strokeLinecap="round"><rect x="3" y="4.5" width="18" height="17" rx="3" /><path d="M3 9h18M8 2v4M16 2v4" /></svg>
              <span className="truncate">{dateLabel}</span>
              {(period || dateFilter !== 'all') && <span className="w-[7px] h-[7px] rounded-full" style={{ background: 'var(--primary)' }} />}
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            {menu === 'date' && (
              <div className="absolute top-[46px] right-0 max-md:top-full max-md:mt-1 max-md:inset-x-4 max-md:w-auto z-40 w-[220px] bg-elevated border border-line-strong rounded-[12px] shadow-md p-1.5">
                {DATE_DEFS.map(([v, label]) => {
                  const on = !period && dateFilter === v;
                  return (
                    <div key={v} onClick={() => { clearPeriod(); setDateFilter(v); setMenu(null); }} className="flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm font-medium cursor-pointer" style={{ color: on ? 'var(--text)' : 'var(--text-2)', background: on ? 'var(--surface-2)' : 'transparent' }}>
                      <span className="w-4 flex-none flex items-center justify-center">{on && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>}</span>
                      {label}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          {/* users filter */}
          <div className="relative max-md:static min-w-0">
            <button onClick={() => toggleMenu('users')} className={`${ctrl} px-3.5 max-md:px-3 max-md:max-w-full`} style={{ borderColor: menu === 'users' ? 'var(--primary)' : 'var(--line-strong)' }}>
              <svg className="max-md:hidden" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM22 20v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" /></svg>
              <span className="truncate">{usersLabel}</span>
              {selUsers.size > 0 && <span className="min-w-[18px] h-[18px] px-[5px] rounded-full text-[11px] font-bold inline-flex items-center justify-center bg-primary text-on-primary">{selUsers.size}</span>}
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            {menu === 'users' && (
              <div className="absolute top-[46px] right-0 max-md:top-full max-md:mt-1 max-md:inset-x-4 max-md:w-auto z-40 w-[250px] bg-elevated border border-line-strong rounded-[12px] shadow-md p-1.5">
                <div className="flex items-center justify-between px-2 pt-1 pb-2">
                  <span className="font-mono text-[10px] tracking-[0.08em] uppercase text-content-3">Assigned to</span>
                  <span onClick={() => setSelUsers(new Set())} className="text-[12px] font-semibold cursor-pointer" style={{ color: selUsers.size > 0 ? 'var(--primary)' : 'var(--text-3)' }}>Clear</span>
                </div>
                {users.map((u) => {
                  const on = selUsers.has(u.id);
                  return (
                    <div key={u.id} onClick={() => setSelUsers((s) => { const n = new Set(s); if (n.has(u.id)) n.delete(u.id); else n.add(u.id); return n; })} className="flex items-center gap-[11px] px-2.5 py-2 rounded-[9px] cursor-pointer" style={{ background: on ? 'color-mix(in srgb, var(--primary) 8%, transparent)' : 'transparent' }}>
                      <span className="w-[19px] h-[19px] flex-none rounded-[6px] border-[1.5px] flex items-center justify-center" style={{ borderColor: on ? 'var(--primary)' : 'var(--line-strong)', background: on ? 'var(--primary)' : 'var(--surface)' }}>
                        {on && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--on-primary)" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>}
                      </span>
                      <Avatar seed={u.displayName} color={ownerColor(u.id)} />
                      <span className="flex-1 text-sm font-semibold text-content">{u.displayName}</span>
                      <span className="font-mono text-[12px] text-content-3">{userCount.get(u.id) ?? 0}</span>
                    </div>
                  );
                })}
                {unassignedCount > 0 && (() => {
                  const on = selUsers.has(UNASSIGNED);
                  return (
                    <div onClick={() => setSelUsers((s) => { const n = new Set(s); if (n.has(UNASSIGNED)) n.delete(UNASSIGNED); else n.add(UNASSIGNED); return n; })} className="flex items-center gap-[11px] px-2.5 py-2 rounded-[9px] cursor-pointer" style={{ background: on ? 'color-mix(in srgb, var(--primary) 8%, transparent)' : 'transparent' }}>
                      <span className="w-[19px] h-[19px] flex-none rounded-[6px] border-[1.5px] flex items-center justify-center" style={{ borderColor: on ? 'var(--primary)' : 'var(--line-strong)', background: on ? 'var(--primary)' : 'var(--surface)' }}>
                        {on && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--on-primary)" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>}
                      </span>
                      <span className="w-6 h-6 flex-none rounded-full border border-dashed border-line-strong" />
                      <span className="flex-1 text-sm font-semibold text-content-2">Unassigned</span>
                      <span className="font-mono text-[12px] text-content-3">{unassignedCount}</span>
                    </div>
                  );
                })()}
                {users.length === 0 && <div className="px-2.5 py-3 text-sm text-content-3">No users</div>}
              </div>
            )}
          </div>
          {canEdit && (
            <button onClick={() => shown.length > 0 && setConfirmAll(true)} disabled={shown.length === 0} className="tap-grow h-10 px-4 max-md:px-3 max-md:ml-auto max-md:shrink-0 flex items-center gap-2 rounded-[11px] font-bold text-sm shadow-sm disabled:cursor-not-allowed"
              style={shown.length > 0 ? { background: 'var(--primary)', color: 'var(--on-primary)' } : { background: 'var(--surface)', color: 'var(--text-3)' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>
              Approve all
            </button>
          )}
          </>}
        </ToolbarRow>} />

      {/* body card */}
      <div className="pt-5 md:pt-6 pb-16">
        <div className="border border-line rounded-[18px] bg-surface shadow-sm" style={{ overflow: 'visible' }}>
          <div className="flex items-center justify-between gap-4 px-4 md:px-6 py-4 md:py-[18px]">
            <div className="flex items-baseline gap-2.5">
              <span className="text-[15px] font-bold tabular-nums text-content">{loaded ? shown.length : '–'} to review</span>
              {anyFilter && <span onClick={resetFilters} className="text-[13px] font-semibold text-primary cursor-pointer">Clear</span>}
              {refreshing && <span className="text-[12px] text-content-3 animate-pulse">Refreshing…</span>}
            </div>
            <span className="font-mono text-[13px] text-content-2 tabular-nums">{loaded ? formatMoney(shownTotal, { kind: 'balance', showZero: true }).text : '–'} pending</span>
          </div>

          {state === 'failed' ? (
            <div className="border-t border-line p-4 md:p-6"><LoadError title="Couldn’t load your reviews" message="Check your connection, then try again. Nothing was approved or changed." onRetry={() => load()} /></div>
          ) : state === 'loading' ? (
            <div className="border-t border-line"><Spinner /></div>
          ) : groups.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3.5 px-6 pt-16 pb-[72px] text-center">
              <div className="w-[60px] h-[60px] rounded-full flex items-center justify-center" style={{ background: 'color-mix(in srgb, var(--positive) 15%, transparent)', color: 'var(--positive)' }}>
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>
              </div>
              <div className="text-[18px] font-extrabold tracking-tight">{anyFilter ? 'No matches' : "You're all caught up"}</div>
              <div className="text-sm text-content-3 max-w-[320px]">{q !== '' ? <span className="block truncate">Nothing matches “{search.trim()}”</span> : anyFilter ? 'No transactions match the current filters.' : 'Every transaction has been reviewed. Nice work.'}</div>
              {anyFilter && <button onClick={resetFilters} className="mt-1 h-10 px-[18px] rounded-[11px] border border-line-strong bg-surface-2 text-content font-semibold text-sm">Clear filters</button>}
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.date}>
                <div className="flex items-center justify-between px-4 md:px-6 py-[9px] bg-surface-2 border-t border-b border-line">
                  <span className="text-[13px] font-semibold text-content-2">{g.header}</span>
                  <span className="font-mono text-[12px] text-content-3 tabular-nums">{g.rows.length} {g.rows.length === 1 ? 'item' : 'items'}</span>
                </div>
                {g.rows.map((r) => {
                  const t = r.transaction;
                  const mLabel = t.merchant?.name || t.description;
                  const reasonText = REASON_LABEL[r.reason] || 'Marked to review';
                  const noteText = r.note?.trim() || '';
                  const amt = <Money amount={t.amount} transfer={t.category?.type === 'transfer'} />;
                  if (isMobile) {
                    // Phones: two-line row; category/assignee edits happen in the detail panel.
                    return (
                      <ListRow key={r.reviewId} onClick={() => openPanel(t.id)} chevron className="border-t-0 border-b"
                        avatar={{ name: mLabel, src: t.merchant?.logoUrl, color: colorVar(mLabel), size: 34 }}
                        title={mLabel}
                        // The note gets its own line: beside the reason a phone has room for only a few letters of it.
                        // Beside a wide amount and assignee the reason itself may not fit one line, so it wraps
                        // rather than losing its end ("Low-confidence cat…").
                        subtitle={<span className="flex-1 flex flex-col gap-0.5">
                          <span className="flex items-start gap-1.5">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--warning)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="flex-none mt-[3px]"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0ZM12 9v4M12 17h.01" /></svg>
                            <span className="font-semibold min-w-0" style={{ color: 'var(--warning)' }}>{reasonText}</span>
                          </span>
                          {noteText && <span className="line-clamp-2 [overflow-wrap:anywhere]">{noteText}</span>}
                        </span>}
                        amount={amt}
                        meta={r.assignee?.displayName ?? 'Unassigned'} />
                    );
                  }
                  return (
                    <div key={r.reviewId} data-review-row={t.id} role="button" tabIndex={0} onClick={() => openPanel(t.id)}
                      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPanel(t.id); } }}
                      className="group flex items-center gap-3.5 px-6 h-[60px] border-b border-line cursor-pointer hover:bg-surface-2 transition-colors outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                      <VendorAvatar name={mLabel} src={t.merchant?.logoUrl || undefined} color={colorVar(mLabel)} size={30} />
                      <div className="flex-[1.5] min-w-0">
                        <div className="font-semibold text-[15px] truncate">{mLabel}</div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--warning)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="flex-none"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></svg>
                          <span className="text-[12.5px] font-semibold truncate" style={{ color: 'var(--warning)' }}>{reasonText}</span>
                          {noteText && <span className="text-[12.5px] text-content-3 truncate min-w-0" title={noteText}>· {noteText}</span>}
                        </div>
                      </div>
                      {/* category (inline-editable) */}
                      <div className="flex-1 min-w-0 relative" onClick={(e) => { if (canEdit) { e.stopPropagation(); setEditCat((v) => (v === t.id ? null : t.id)); setCatSearch(''); setMenu(null); setEditAssign(null); } }}>
                        <button type="button" disabled={!canEdit} aria-haspopup="dialog" aria-expanded={editCat === t.id} aria-label={`Category: ${t.category?.subName ?? 'Uncategorized'}`}
                          className={`w-full flex items-center gap-2.5 h-9 px-2 -mx-2 rounded-[8px] text-[13px] text-content-2 text-left border border-transparent hover:border-line-strong transition-colors disabled:hover:border-transparent ${FOCUS_RING}`} style={{ cursor: canEdit ? 'pointer' : 'default' }}>
                          <span className="flex-none text-[15px] leading-none">{t.category ? getCategoryEmoji(t.category.subName ?? t.category.groupName, t.category.groupName) : '🏷️'}</span>
                          <span className="truncate flex-1">{t.category?.subName ?? 'Uncategorized'}</span>
                          {canEdit && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" className="flex-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity"><path d="m6 9 6 6 6-6" /></svg>}
                        </button>
                        {editCat === t.id && (
                          <div data-row-picker onClick={(e) => e.stopPropagation()} onKeyDown={(e) => closeOnEscape(e, () => setEditCat(null))} className="absolute top-9 left-0 z-[60] w-64 bg-elevated border border-line-strong rounded-[12px] shadow-md overflow-hidden">
                            <div className="p-2 border-b border-line"><input autoFocus value={catSearch} onChange={(e) => setCatSearch(e.target.value)} placeholder="Search categories…" className="w-full h-9 px-3 rounded-lg bg-surface-2 border border-line text-content text-sm outline-none" /></div>
                            <div className="max-h-60 overflow-y-auto p-1.5">
                              {catMatches.map((c) => (
                                <button key={c.id} onClick={() => { notePlace(t.id); setTxnCategory(t, c.id); }} className="flex items-center gap-2.5 w-full text-left px-3 py-2 rounded-lg text-sm text-content hover:bg-surface-2">
                                  <span className="text-[15px] leading-none">{getCategoryEmoji(c.sub_name, c.group_name)}</span>
                                  <span className="truncate">{c.sub_name}</span>
                                  <span className="ml-auto text-xs text-content-3 truncate">{c.group_name}</span>
                                </button>
                              ))}
                              {catMatches.length === 0 && <div className="px-3 py-2 text-sm text-content-3">{catSearch.trim() ? <span className="block truncate">Nothing matches “{catSearch.trim()}”</span> : 'No matches'}</div>}
                            </div>
                          </div>
                        )}
                      </div>
                      {/* assignee / reassign */}
                      <div onClick={(e) => { e.stopPropagation(); if (canEdit) setEditAssign((v) => (v === t.id ? null : t.id)); setMenu(null); setEditCat(null); }}
                        className="flex-1 min-w-0 relative">
                        <button type="button" disabled={!canEdit} aria-haspopup="dialog" aria-expanded={editAssign === t.id} aria-label={`Assigned to ${r.assignee?.displayName ?? 'nobody'}`}
                          className={`w-full flex items-center gap-2.5 h-[38px] px-2.5 rounded-[9px] text-left border border-transparent hover:border-line-strong hover:bg-elevated disabled:hover:border-transparent disabled:hover:bg-transparent transition-colors ${FOCUS_RING}`} style={{ cursor: canEdit ? 'pointer' : 'default' }}>
                          {r.assignee ? <Avatar seed={r.assignee.displayName} color={ownerColor(r.assignee.id)} /> : <span className="w-6 h-6 flex-none rounded-full border border-dashed border-line-strong" />}
                          <span className="text-[13.5px] font-semibold text-content-2 truncate">{r.assignee?.displayName ?? 'Unassigned'}</span>
                          {canEdit && <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" className="flex-none"><path d="m6 9 6 6 6-6" /></svg>}
                        </button>
                        {editAssign === t.id && (
                          <div data-row-picker onClick={(e) => e.stopPropagation()} onKeyDown={(e) => closeOnEscape(e, () => setEditAssign(null))} className="absolute top-[42px] left-0 z-[60] w-[210px] bg-elevated border border-line-strong rounded-[12px] shadow-md p-1.5">
                            <div className="px-2 pt-1 pb-1.5 font-mono text-[10px] tracking-[0.08em] uppercase text-content-3">Reassign to</div>
                            {users.map((u, ui) => {
                              const cur = r.assignee?.id === u.id;
                              return (
                                <button type="button" key={u.id} autoFocus={ui === 0} aria-pressed={cur} onClick={(e) => { notePlace(t.id); pickerOpener(e.currentTarget)?.focus(); reassign(t.id, u.id); }} className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] text-sm font-semibold text-left cursor-pointer outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring" style={{ color: cur ? 'var(--primary)' : 'var(--text)', background: cur ? 'color-mix(in srgb, var(--primary) 12%, transparent)' : 'transparent' }}>
                                  <Avatar seed={u.displayName} color={ownerColor(u.id)} size={22} font={10} />{u.displayName}
                                </button>
                              );
                            })}
                            {users.length === 0 && <div className="px-2.5 py-2 text-sm text-content-3">No users</div>}
                          </div>
                        )}
                      </div>
                      <div className="min-w-[112px] flex-none text-right font-bold text-[15px]">{amt}</div>
                      {canEdit && (
                        <button type="button" onClick={(e) => { e.stopPropagation(); notePlace(t.id); resolve([t.id]); }} aria-label="Mark reviewed" title="Mark reviewed"
                          className={`w-9 h-9 flex-none flex items-center justify-center rounded-[10px] cursor-pointer opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity ${FOCUS_RING}`}
                          style={{ background: 'color-mix(in srgb, var(--positive) 15%, transparent)', border: '1px solid color-mix(in srgb, var(--positive) 40%, transparent)', color: 'var(--positive)' }}>
                          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>

      {anyOverlay && <div onClick={closeAll} className="fixed inset-0 z-[35]" />}

      {/* approve-all confirm */}
      <ResponsiveModal
        isOpen={confirmAll}
        onClose={() => setConfirmAll(false)}
        title={approveText.title}
        footer={(
          <div className="flex items-center gap-2.5 md:justify-end">
            <Button variant="secondary" onClick={() => setConfirmAll(false)} className="flex-1 md:flex-none">{approveText.approvable === 0 ? 'Close' : 'Cancel'}</Button>
            {approveText.approvable > 0 && <Button onClick={() => { const ids = shown.map((r) => r.transaction.id); setConfirmAll(false); resolve(ids); }} loading={busy} className="flex-1 md:flex-none">Mark reviewed</Button>}
          </div>
        )}
      >
        <p className="text-sm text-content-2 m-0">{approveText.body}</p>
      </ResponsiveModal>

      {/* in-page transaction detail: a bottom sheet on phones, a side drawer on desktop */}
      {detail && (() => {
        const d = detail;
        const loaded = d.account !== undefined;
        const label = d.merchant?.name || d.description || '';
        const fieldCls = 'w-full h-11 pl-3.5 pr-9 rounded-[11px] bg-surface-2 border border-line text-content text-sm outline-none appearance-none cursor-pointer disabled:cursor-default';
        const chevron = <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>;
        const labelCls = 'text-[11px] font-semibold text-content-3 mb-1.5';
        const content = !loaded ? <Spinner size={24} className="py-10" /> : (
          <>
              <Money amount={d.amount} transfer={d.category?.type === 'transfer'} className="block text-right font-extrabold text-[22px] mb-5" />

              {d.review?.status === 'resolved' && (
                <div className="mb-4 text-[13px] font-semibold px-3 py-2 rounded-[10px]" style={{ background: 'color-mix(in srgb, var(--positive) 12%, transparent)', color: 'var(--positive)' }}>Reviewed</div>
              )}

              <div className={labelCls}>Category</div>
              <div className="relative mb-4">
                <select value={d.category?.id ?? ''} onChange={(e) => e.target.value && setTxnCategory(d, parseInt(e.target.value, 10))} className={fieldCls} disabled={!canEdit}>
                  <option value="">Uncategorized</option>
                  {catGroups.map(([grp, cats]) => (
                    <optgroup key={grp} label={grp}>{cats.map((c) => <option key={c.id} value={c.id}>{c.sub_name}</option>)}</optgroup>
                  ))}
                </select>
                {chevron}
              </div>

              <div className={labelCls}>Transaction note</div>
              <textarea value={detailNote} onChange={(e) => setDetailNote(e.target.value)} disabled={!canEdit}
                onBlur={() => { if (canEdit && (d.note ?? '') !== detailNote) { saveTxnNote(d, detailNote).then(() => refetchDetail(d.id)); } }}
                placeholder="Add a note…" className="w-full min-h-[64px] resize-y p-3 rounded-[11px] bg-surface-2 border border-line text-content text-sm outline-none mb-5" />

              <RefundSection txnId={d.id} creditAmount={d.amount} canEdit={canEdit} refreshKey={`${d.category?.id ?? 0}:${d.review?.status ?? ''}`}
                onChanged={async () => { notifyChanged(); load({ silent: true }); await refetchDetail(d.id); }}
                onOpenTransaction={(id) => openPanel(id)} />

              {canEdit && (
                <div className="rounded-[12px] border p-3 mb-5" style={{ borderColor: d.needsReview ? 'color-mix(in srgb, var(--warning) 45%, var(--line))' : 'var(--line)', background: d.needsReview ? 'color-mix(in srgb, var(--warning) 8%, transparent)' : 'transparent' }}>
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <span className="text-[13px] font-semibold" style={{ color: d.needsReview ? 'var(--warning)' : 'var(--text-2)' }}>{d.needsReview ? (REASON_LABEL[d.review?.reason ?? ''] ?? 'Marked to review') : 'No review needed'}</span>
                    {d.needsReview && d.review?.reason !== 'possible_refund' && <button onClick={(e) => { reviewedFrom.current = e.currentTarget.closest<HTMLElement>('[role=dialog]'); resolve([d.id]); }} className="h-8 max-md:h-11 px-3 rounded-lg bg-primary text-on-primary font-bold text-[13px] shrink-0">Mark reviewed</button>}
                  </div>
                  {d.needsReview && (
                    <>
                      <div className={labelCls}>Assign to</div>
                      <div className="relative mb-3">
                        <select value={d.review?.assignee?.id ?? ''} onChange={(e) => e.target.value && reassign(d.id, parseInt(e.target.value, 10))} className={fieldCls}>
                          {!d.review?.assignee && <option value="" disabled>Select assignee…</option>}
                          {users.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}
                        </select>
                        {chevron}
                      </div>
                      <div className={labelCls}>Review note</div>
                      <textarea value={detailReviewNote} onChange={(e) => setDetailReviewNote(e.target.value)}
                        onBlur={() => { if ((d.review?.note ?? '') !== detailReviewNote) saveReviewNote(d.id, detailReviewNote).then(() => refetchDetail(d.id)); }}
                        placeholder="Why does this need review?" className="w-full min-h-[56px] resize-y p-3 rounded-[10px] bg-surface-2 border border-line text-content text-sm outline-none" />
                    </>
                  )}
                </div>
              )}

              <Link to={`/transactions?review=${d.id}`} className="tap-area inline-block text-[13px] font-semibold text-primary">Open in Transactions →</Link>
          </>
        );
        if (isMobile) {
          const meta = loaded ? reviewSheetMeta(parseDate(d.date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }), d.account.name, d.account.lastFour) : null;
          return (
            <BottomSheet
              isOpen
              onClose={() => setDetail(null)}
              title={loaded ? label : 'Loading…'}
              description={meta ? (
                <>
                  <span className="shrink-0">{meta.dateText} ·</span>
                  <VendorAvatar name={d.account.name} src={d.account.logoUrl || undefined} color={d.account.color || 'var(--c-blue)'} size={16} />
                  <span className="truncate">{meta.account}</span>
                </>
              ) : undefined}
              descriptionTitle={meta ? meta.tooltip : undefined}
              icon={loaded ? <VendorAvatar name={label} src={d.merchant?.logoUrl || undefined} color={colorVar(label)} size={40} /> : undefined}
              truncateDescription
            >
              {content}
            </BottomSheet>
          );
        }
        return (
          <>
            <div className="fixed inset-0 z-[70]" style={{ background: 'var(--bg-modal)' }} onClick={() => setDetail(null)} />
            <div ref={drawerRef} role="dialog" aria-modal="true" aria-label={loaded ? label : 'Transaction'}
              className="fixed top-0 right-0 bottom-0 z-[80] w-[420px] max-w-[calc(100vw-24px)] bg-surface border-l border-line shadow-md overflow-y-auto">
              <div className="p-5">
            <div className="flex items-start justify-between gap-3 mb-5">
              <div className="flex items-center gap-3 min-w-0">
                {loaded && <VendorAvatar name={label} src={d.merchant?.logoUrl || undefined} color={colorVar(label)} size={38} />}
                <div className="min-w-0">
                  <div className="font-extrabold text-[17px] truncate">{loaded ? label : 'Loading…'}</div>
                  {loaded && (
                    <div className="text-[13px] text-content-3 flex items-center gap-1.5">
                      <span>{parseDate(d.date).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })} ·</span>
                      <VendorAvatar name={d.account.name} src={d.account.logoUrl || undefined} color={d.account.color || 'var(--c-blue)'} size={16} />
                      <span>{d.account.name}</span>
                    </div>
                  )}
                </div>
              </div>
              <button onClick={() => setDetail(null)} aria-label="Close" className="shrink-0 w-8 h-8 flex items-center justify-center rounded-full bg-surface-2 border border-line-strong text-content-2"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg></button>
            </div>

                {content}
              </div>
            </div>
          </>
        );
      })()}
    </div>
  );
}
