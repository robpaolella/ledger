import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { apiFetch } from '../lib/api';
import { accountShortName } from '../lib/accounts';
import NoAccountsPointer from '../components/NoAccountsPointer';
import { pageQuery, pagingHint, hasMoreTxns, fetchAllPages, txnListState, type ReportsSort } from '../lib/reportsPaging';
import { buildReportsCsv, contributionDrillTxn } from '../lib/reportsCsv';
import { scopeTxnsToCategory, type ScopeLeg, type CatScope } from '../lib/categoryScope';
import { formatMoney, type UncategorizedBucketed, type ReportContribution, type ReportContributionTransaction } from '@ledger/shared';
import ContributionsCard from '../components/reports/ContributionsCard';
import { Money } from '../components/Money';
import UncategorizedNotice from '../components/UncategorizedNotice';
import { getCategoryEmoji, getCategoryColorVar, useCategoryEmojis } from '../lib/categoryMeta';
import { useToast } from '../context/ToastContext';
import Spinner from '../components/Spinner';
import { VendorAvatar } from '../components/primitives';
import MonthSwitcher from '../components/MonthSwitcher';
import PageHeader from '../components/PageHeader';
import { ListRow } from '../components/ListRow';
import { useIsMobile } from '../hooks/useIsMobile';
import { periodTotals, savedSummary, miniSeries, flowPieces, type PieceInput } from '../lib/reportsChart';
import IncomeExpenseChart, { type ChartColumn } from '../components/charts/IncomeExpenseChart';
import MoneyFlowBar, { type BarPiece } from '../components/reports/MoneyFlowBar';
import MiniBars from '../components/reports/MiniBars';
import LoadError from '../components/LoadError';
import Button from '../components/Button';
import { loadState } from '../lib/loadState';
import FilterPopover from '../components/FilterPopover';
import DateRangePopover from '../components/DateRangePopover';
import { type FilterDraft, EMPTY_FILTER, filterDraftCount } from '../components/filterModel';

// ── Types (mirror GET /api/reports/period + GET /api/transactions) ──
interface Bucket { label: string; start: string; end: string }
interface PeriodCat { categoryId: number; groupName: string; subName: string; type: string; sortOrder: number; total: number; buckets: number[] }
interface PeriodKpis { income: number; expenses: number; net: number; savingsRate: number; incomeSourceCount: number }
interface PeriodData { range: { start: string; end: string; months: number }; buckets: Bucket[]; categories: PeriodCat[]; kpis: PeriodKpis; uncategorized: UncategorizedBucketed; contributions: ReportContribution[] }
interface Txn {
  id: number; date: string; description: string | null; amount: number;
  /** Contribution drill-in rows only: a unique key, and "from → to" in place of the account. */
  rowKey?: string; route?: string;
  merchant: { id?: number; name: string; logoUrl?: string | null } | null;
  account: { id?: number; name: string; lastFour: string | null; logoUrl?: string | null; color?: string | null } | null;
  category: { id: number; groupName: string; subName: string; displayName: string; type: string } | null;
  splits?: ScopeLeg[] | null;
}
interface MerchantOpt { id: number; name: string }
interface AccountOpt { id: number; name: string; last_four?: string | null; classification?: string | null }
interface CategoryRow { id: number; group_name: string; sub_name: string; type: string }

type Preset = '1M' | '3M' | '6M' | 'YTD' | 'CY' | '1Y' | 'custom';
type CatView = 'summary' | 'timeline';
type SortId = ReportsSort;

const MFULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SUBPAL = ['--c-violet', '--c-blue', '--c-teal', '--c-orange', '--c-green', '--c-fuchsia', '--c-amber', '--c-rose', '--c-indigo'];
const subColor = (i: number) => `var(${SUBPAL[i % SUBPAL.length]})`;

// Plain figures (KPIs, per-month and per-group amounts): whole dollars, "$0" at zero.
const dollars = (v: number) => formatMoney(v, { kind: 'balance', precision: 'whole', showZero: true }).text;
// Net figures: a real minus when negative, coloured good or bad; zero stays "$0", good.
const netFigure = (v: number) => formatMoney(v, { kind: 'total', precision: 'whole', showZero: true, zeroTone: 'positive' });
const pad2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const usDate = (iso: string) => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };

const PRESETS: { id: Preset; name: string }[] = [
  { id: '1M', name: 'This month' },
  { id: '3M', name: 'Last 3 months' },
  { id: '6M', name: 'Last 6 months' },
  { id: 'YTD', name: 'Year to date' },
  { id: 'CY', name: 'This year' },
  { id: '1Y', name: 'Last 12 months' },
];

function presetRange(preset: Preset, customStart: string, customEnd: string): { start: string; end: string; label: string } {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const firstOf = (yy: number, mm: number) => ymd(new Date(yy, mm, 1));
  const lastOf = (yy: number, mm: number) => ymd(new Date(yy, mm + 1, 0));
  switch (preset) {
    case '1M': return { start: firstOf(y, m), end: lastOf(y, m), label: 'This month' };
    case '3M': return { start: ymd(new Date(y, m - 2, 1)), end: lastOf(y, m), label: 'Last 3 months' };
    case '6M': return { start: ymd(new Date(y, m - 5, 1)), end: lastOf(y, m), label: 'Last 6 months' };
    case 'YTD': return { start: firstOf(y, 0), end: ymd(now), label: 'Year to date' };
    case 'CY': return { start: firstOf(y, 0), end: lastOf(y, 11), label: 'This year' };
    case '1Y': return { start: ymd(new Date(y, m - 11, 1)), end: lastOf(y, m), label: 'Last 12 months' };
    case 'custom': return { start: customStart, end: customEnd, label: `${usDate(customStart)} – ${usDate(customEnd)}` };
  }
}

// Category tokens (canonical FilterDraft): 'sub:<id>' and 'group:<name>'.
const catIdsOf = (f: FilterDraft) => f.category.filter((c) => c.startsWith('sub:')).map((c) => c.slice(4));
const groupsOf = (f: FilterDraft) => f.category.filter((c) => c.startsWith('group:')).map((c) => c.slice(6));

// Build the querystring the (applied) filter set contributes to /reports/period.
function reportFilterParams(f: FilterDraft): URLSearchParams {
  const p = new URLSearchParams();
  if (f.account.length) p.set('accountIds', f.account.join(','));
  if (f.merchant.length) p.set('merchantIds', f.merchant.join(','));
  const catIds = catIdsOf(f), groups = groupsOf(f);
  if (catIds.length) p.set('categoryIds', catIds.join(','));
  if (groups.length) p.set('groupNames', groups.join(','));
  if (f.op) {
    p.set('amountOp', f.op);
    if (f.op === 'bt') { if (f.min) p.set('amountMin', f.min); if (f.max) p.set('amountMax', f.max); }
    else if (f.val) p.set('amountValue', f.val);
  }
  // Type = Debits/Credits, treated (like Transactions) as category type.
  if (f.type === 'Expense') p.set('catType', 'expense');
  else if (f.type === 'Income') p.set('catType', 'income');
  return p;
}

// ── Derived group/section model from the flat per-category list ──
interface GroupAgg { groupName: string; type: string; total: number; buckets: number[]; subs: PeriodCat[] }
interface Section { key: string; label: string; total: number; groups: GroupAgg[]; unc: number[] }

// Uncategorized money counts toward its side's total (money out under Expenses, money in
// under Income) but has no group, so it rides along as per-bucket amounts in `unc`.
function buildSections(cats: PeriodCat[], nBuckets: number, unc: UncategorizedBucketed): Record<string, Section> {
  const mk = (key: string, label: string, type: string): Section => {
    const uncBuckets = Array.from({ length: nBuckets }, (_, i) => (type === 'income' ? unc.buckets[i]?.moneyIn : unc.buckets[i]?.moneyOut) ?? 0);
    const groupMap = new Map<string, GroupAgg>();
    for (const c of cats.filter((x) => x.type === type)) {
      let g = groupMap.get(c.groupName);
      if (!g) { g = { groupName: c.groupName, type, total: 0, buckets: new Array(nBuckets).fill(0), subs: [] }; groupMap.set(c.groupName, g); }
      g.total += c.total;
      c.buckets.forEach((v, i) => { g!.buckets[i] += v; });
      g.subs.push(c);
    }
    const groups = Array.from(groupMap.values()).sort((a, b) => b.total - a.total);
    groups.forEach((g) => g.subs.sort((a, b) => b.total - a.total));
    return { key, label, type, total: groups.reduce((s, g) => s + g.total, 0) + uncBuckets.reduce((a, b) => a + b, 0), groups, unc: uncBuckets } as Section;
  };
  return { income: mk('income', 'Income', 'income'), expenses: mk('expenses', 'Expenses', 'expense') };
}

export default function ReportsPage() {
  const isMobile = useIsMobile();
  useCategoryEmojis(); // re-render when stored category emojis load/change
  // ── period ──
  const [preset, setPreset] = useState<Preset>('YTD');
  const [customStart, setCustomStart] = useState(ymd(new Date(new Date().getFullYear(), 0, 1)));
  const [customEnd, setCustomEnd] = useState(ymd(new Date()));
  const range = useMemo(() => presetRange(preset, customStart, customEnd), [preset, customStart, customEnd]);

  // ── filters (draft in popover, applied drives fetch) ──
  const [filters, setFilters] = useState<FilterDraft>(EMPTY_FILTER);
  const [draft, setDraft] = useState<FilterDraft>(EMPTY_FILTER);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterTab, setFilterTab] = useState('Categories');
  const [filterSearch, setFilterSearch] = useState('');

  // ── view state ──
  const [catView, setCatView] = useState<CatView>('summary');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({}); // per-group inline expand (key = `${section}|${group}`)
  const [focusGroup, setFocusGroup] = useState<string | null>(null);
  const [focusContribution, setFocusContribution] = useState<number | null>(null); // a Contributions row's category id
  const [pieceHover, setPieceHover] = useState<string | null>(null); // the key of a bar piece pointed at: paints its share in each red column
  const [pick, setPick] = useState<number | null>(null); // a chart period shown in the bar; the stats line and Category breakdown keep the whole range

  const [txnSort, setTxnSort] = useState<SortId>('date_desc');
  const [sortOpen, setSortOpen] = useState(false);

  // ── data ──
  const [report, setReport] = useState<PeriodData | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0); // bumped by "Try again"
  const [txns, setTxns] = useState<Txn[]>([]);
  const [txnTotal, setTxnTotal] = useState(0);
  const [txnFailed, setTxnFailed] = useState(false); // the list could not load (shown in the card, with "Try again")
  const [txnReload, setTxnReload] = useState(0); // bumped by the card's "Try again"
  const [merchants, setMerchants] = useState<MerchantOpt[]>([]);
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false); // true once /accounts answered, even with none
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [groupMeta, setGroupMeta] = useState<{ name: string; type: string; color: string | null }[]>([]);

  const { addToast } = useToast();
  const [loadingMore, setLoadingMore] = useState(false);
  const txnReq = useRef(0); // latest request wins; older responses are dropped
  const appliedKey = useMemo(() => JSON.stringify(filters), [filters]);

  // Load filter option lists once.
  useEffect(() => {
    apiFetch<{ data: MerchantOpt[] }>('/merchants').then((r) => setMerchants(r.data)).catch(() => {});
    apiFetch<{ data: AccountOpt[] }>('/accounts').then((r) => { setAccounts(r.data); setAccountsLoaded(true); }).catch(() => {});
    apiFetch<{ data: CategoryRow[] }>('/categories').then((r) => setCategories(r.data)).catch(() => {});
    apiFetch<{ data: { name: string; type: string; color: string | null }[] }>('/categories/groups').then((r) => setGroupMeta(r.data)).catch(() => {});
  }, []);

  // Owner-chosen group swatch colors, keyed by `${type}:${name}` (DB type: income/expense).
  const groupColorMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const g of groupMeta) if (g.color) m[`${g.type}:${g.name}`] = g.color;
    return m;
  }, [groupMeta]);
  // Section keys are plural (expenses); DB type is singular (expense).
  const typeOfSection = (sk: string) => (sk === 'expenses' ? 'expense' : sk);
  const groupColorVar = (type: string, name: string) => {
    const c = groupColorMap[`${type}:${name}`];
    return c ? `var(--${c})` : getCategoryColorVar(name);
  };

  // Load the period report.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const p = reportFilterParams(filters);
    p.set('start', range.start); p.set('end', range.end);
    apiFetch<{ data: PeriodData }>(`/reports/period?${p.toString()}`)
      .then((r) => { if (!cancelled) setReport(r.data); })
      .catch(() => { if (!cancelled) setReport(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [range.start, range.end, appliedKey, filters, reloadKey]);

  // Load transactions for the bottom card (range + applied filters + focus + sort), a page at a time.
  const fetchTxnPage = useCallback((loaded: number, size?: number) => {
    if (focusContribution != null) {
      const c = report?.contributions.find((x) => x.categoryId === focusContribution);
      const q = reportFilterParams(filters);
      q.set('start', range.start); q.set('end', range.end);
      for (const [k, v] of Object.entries(pageQuery(txnSort, loaded, size))) q.set(k, v);
      return apiFetch<{ data: ReportContributionTransaction[]; total: number }>(`/reports/contributions/${focusContribution}/transactions?${q.toString()}`)
        .then((r) => ({ rows: r.data.map((row) => contributionDrillTxn(row, { categoryId: focusContribution, groupName: c?.groupName ?? '', name: c?.name ?? '', external: c?.external, accounts: c?.accounts })) as Txn[], total: r.total ?? r.data.length }));
    }
    const p = new URLSearchParams();
    p.set('startDate', range.start); p.set('endDate', range.end);
    for (const [k, v] of Object.entries(pageQuery(txnSort, loaded, size))) p.set(k, v);
    let scope: CatScope = {};
    if (focusGroup) { p.set('groupName', focusGroup); scope = { groupNames: [focusGroup] }; }
    else {
      const groups = groupsOf(filters), catIds = catIdsOf(filters);
      if (groups.length) p.set('groupNames', groups.join(','));
      if (catIds.length) p.set('categoryIds', catIds.join(','));
      scope = { groupNames: groups, categoryIds: catIds.map(Number) };
    }
    if (filters.merchant.length) p.set('merchantIds', filters.merchant.join(','));
    if (filters.account.length) p.set('accountIds', filters.account.join(','));
    if (filters.op) {
      p.set('amountOp', filters.op);
      if (filters.op === 'bt') { if (filters.min) p.set('amountMin', filters.min); if (filters.max) p.set('amountMax', filters.max); }
      else if (filters.val) p.set('amountValue', filters.val);
    }
    if (filters.type === 'Expense') p.set('type', 'expense');
    else if (filters.type === 'Income') p.set('type', 'income');
    return apiFetch<{ data: Txn[]; total: number }>(`/transactions?${p.toString()}`)
      .then((r) => ({ rows: scopeTxnsToCategory(r.data, scope), total: r.total ?? r.data.length }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.start, range.end, appliedKey, filters, focusGroup, focusContribution, txnSort]);

  // First page: reloads whenever the range, filters, focus or sort change.
  useEffect(() => {
    const req = ++txnReq.current;
    setLoadingMore(false);
    setTxnFailed(false);
    fetchTxnPage(0)
      .then((r) => { if (req === txnReq.current) { setTxns(r.rows); setTxnTotal(r.total); } })
      .catch(() => { if (req === txnReq.current) { setTxns([]); setTxnTotal(0); setTxnFailed(true); } });
  }, [fetchTxnPage, txnReload]);

  const showMoreTxns = () => {
    if (loadingMore) return;
    const req = ++txnReq.current;
    setLoadingMore(true);
    fetchTxnPage(txns.length)
      .then((r) => { if (req === txnReq.current) { setTxns((cur) => [...cur, ...r.rows]); setTxnTotal(r.total); } })
      .catch(() => {})
      .finally(() => { if (req === txnReq.current) setLoadingMore(false); });
  };

  const [tlPick, setTlPick] = useState<number | null>(null);
  useEffect(() => { setTlPick(null); setPick(null); }, [report]);
  const buckets = report?.buckets ?? [];
  const nB = buckets.length;
  const sections = useMemo(() => (report ? buildSections(report.categories, nB, report.uncategorized) : null), [report, nB]);

  // Focused group object (drill target).
  const focusObj = (() => {
    if (!focusGroup || !sections) return null;
    for (const s of Object.values(sections)) { const g = s.groups.find((x) => x.groupName === focusGroup); if (g) return { section: s, group: g }; }
    return null;
  })();

  // Focused Contributions row (drill target), if it is still in the report.
  const contribObj = focusContribution != null ? report?.contributions.find((c) => c.categoryId === focusContribution) ?? null : null;

  const drillTo = useCallback((groupName: string) => {
    setFocusContribution(null); setFocusGroup(groupName); setPieceHover(null);
  }, []);
  const drillToContribution = useCallback((c: ReportContribution) => {
    setFocusGroup(null); setFocusContribution(c.categoryId);
  }, []);
  const clearFocus = useCallback(() => { setFocusGroup(null); setFocusContribution(null); setPieceHover(null); }, []);

  // If the focused group vanishes after a period/filter change, drop the focus so
  // the transactions card and the rest of the page stay in sync.
  useEffect(() => { if (focusGroup && report && !focusObj) clearFocus(); }, [focusGroup, report, focusObj, clearFocus]);
  useEffect(() => { if (focusContribution != null && report && !contribObj) clearFocus(); }, [focusContribution, report, contribObj, clearFocus]);

  const applyFilters = () => { setFilters(draft); setFilterOpen(false); };
  const openFilters = () => { setDraft(filters); setFilterTab('Categories'); setFilterSearch(''); setFilterOpen(true); };
  const clearDraft = () => setDraft(EMPTY_FILTER);

  // CSV export of the current (filtered) transactions.
  const exportCsv = async () => {
    // The list only holds the pages loaded so far; export the whole range, in list order.
    let all: Txn[];
    try { all = await fetchAllPages((offset, size) => fetchTxnPage(offset, size)); } catch { addToast('Could not export your transactions. Please try again.', 'error'); return; }
    const blob = new Blob([buildReportsCsv(all)], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `reports-${range.start}_to_${range.end}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  };

  const fCount = filterDraftCount(filters);

  // Category groups for the shared filter popover.
  const categoryGroups = (() => {
    const groups: { group: string; subs: { id: number; sub: string }[] }[] = [];
    const seen = new Set<string>();
    for (const c of categories) {
      if (!seen.has(c.group_name)) { seen.add(c.group_name); groups.push({ group: c.group_name, subs: categories.filter((x) => x.group_name === c.group_name).map((x) => ({ id: x.id, sub: x.sub_name })) }); }
    }
    return groups;
  })();

  const exportEl = (
    <button onClick={exportCsv} title="Export CSV" className="tap-grow-sq w-10 h-10 shrink-0 flex items-center justify-center bg-surface border border-line-strong rounded-[11px] text-content-2 hover:bg-surface-2">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12M7 10l5 5 5-5M4 21h16" /></svg>
          </button>
  );

  const header = (
      <PageHeader title="Reports" subtitle={range.label} mobileActions={exportEl} right={<>
          {/* Clear all — far left; shows whenever any filter is applied (matches Transactions). */}
          {(fCount > 0 || preset !== 'YTD') && (
            <button onClick={() => {
              setFilters(EMPTY_FILTER); setDraft(EMPTY_FILTER);
              setPreset('YTD');
              setCustomStart(ymd(new Date(new Date().getFullYear(), 0, 1)));
              setCustomEnd(ymd(new Date()));
            }} className="tap-grow h-10 px-2.5 text-primary hover:text-primary-hover font-semibold text-sm">Clear</button>
          )}
          {/* Date range (shared DateRangePopover) */}
          <DateRangePopover
            presets={PRESETS.map((p) => ({ value: p.id, label: p.name }))}
            value={{ preset, start: preset === 'custom' ? customStart : '', end: preset === 'custom' ? customEnd : '' }}
            label={range.label}
            active={preset !== 'YTD'}
            requireBoth
            clearValue={{ preset: 'YTD', start: '', end: '' }}
            onOpen={() => setFilterOpen(false)}
            onApply={(v) => { setPreset(v.preset as Preset); setCustomStart(v.start); setCustomEnd(v.end); }}
          />
          {/* Filters */}
          <div className="relative">
            <button onClick={() => (filterOpen ? setFilterOpen(false) : openFilters())} className="tap-grow flex items-center gap-2 h-10 px-3.5 rounded-[11px] bg-surface text-sm font-semibold text-content" style={{ border: `2px solid ${filterOpen ? 'var(--primary)' : 'var(--line-strong)'}` }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-2)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
              Filters
              {fCount > 0 && <span className="min-w-5 h-5 px-1.5 rounded-full bg-primary text-white text-[11px] font-bold flex items-center justify-center">{fCount}</span>}
            </button>
            {filterOpen && (
              <FilterPopover
                draft={draft} setDraft={setDraft}
                categoryGroups={categoryGroups} accounts={accounts} merchants={merchants} categories={categories}
                search={filterSearch} setSearch={setFilterSearch} tab={filterTab} setTab={setFilterTab}
                onClear={clearDraft} onCancel={() => setFilterOpen(false)} onApply={applyFilters}
              />
            )}
          </div>
          {!isMobile && exportEl}
        </>} />
  );

  const state = loadState({ hasData: !!report && !!sections, failed: !loading && !report });
  if (state !== 'loaded' || !report || !sections) {
    return (
      <div className="pb-16">
        {header}
        {state === 'failed'
          ? <LoadError title="Couldn’t load your reports" message="Check your connection, then try again. You can also change the date range or filters above." onRetry={() => setReloadKey((n) => n + 1)} />
          : <Spinner />}
      </div>
    );
  }

  const k = report.kpis;
  const months = Math.max(1, report.range.months);
  // Direction comes from the rounded Net, so a few cents short reads "$0", not "over income".
  const kept = netFigure(k.net).tone !== 'negative';
  const netTone = kept ? 'text-positive' : 'text-negative';
  const kpis = [
    { label: 'Income', value: dollars(k.income), sub: `${k.incomeSourceCount} income source${k.incomeSourceCount === 1 ? '' : 's'}`, color: 'text-content', subColor: 'text-content-3' },
    { label: 'Expenses', value: dollars(k.expenses), sub: `${dollars(k.expenses / months)} avg / mo`, color: 'text-content', subColor: 'text-content-3' },
    { label: 'Net', value: netFigure(k.net).text, sub: kept ? '▲ saved' : '▼ over income', color: netTone, subColor: netTone },
    { label: 'Savings rate', value: `${Math.round(k.savingsRate * 100)}%`, sub: `${netFigure(k.net / months).text} avg / mo`, color: 'text-content', subColor: netTone },
  ];

  // ── PERIOD FIGURES (the chart's columns, the stats line, the mini bars) ──
  const weeklyB = nB > 0 && buckets[0].label.startsWith('Wk');
  const periodTitleOf = (i: number) => {
    const b = buckets[i];
    if (!b) return '';
    const [sy, sm, sd] = b.start.split('-').map(Number);
    const [, em, ed] = b.end.split('-').map(Number);
    const mon = (m: number) => MFULL[m - 1].slice(0, 3);
    if (weeklyB) return `${b.label} · ${mon(sm)} ${sd}–${em === sm ? '' : `${mon(em)} `}${ed}`;
    return b.label.includes("'") ? b.label : `${b.label} ${sy}`;
  };
  const periods = periodTotals(sections.income.groups.map((g) => g.buckets), sections.expenses.groups.map((g) => g.buckets), sections.income.unc, sections.expenses.unc, nB);
  const unit = weeklyB ? 'week' : 'month';
  const saved = savedSummary(periods);
  const mini = miniSeries(periods);
  const miniByKpi: Record<string, { values: number[]; tone: 'up' | 'down' | 'signed' }> = {
    Income: { values: mini.income, tone: 'up' }, Expenses: { values: mini.expenses, tone: 'down' },
    Net: { values: mini.net, tone: 'signed' }, 'Savings rate': { values: mini.savingsRate, tone: 'signed' },
  };
  const pi = pick != null && pick < nB ? pick : null;
  const hasAnyMoney = periods.some((p) => p.income !== 0 || p.expenses !== 0);

  // ── BREAKDOWN BAR (where the range's, or the picked period's, income went) ──
  const expGroups = sections.expenses.groups;
  const uncOutTotal = sections.expenses.unc.reduce((a, b) => a + b, 0);
  const subIdx = focusObj ? new Map(focusObj.group.subs.map((s, i) => [`s${s.categoryId}`, i])) : null;
  const pieceItems: PieceInput[] = focusObj
    ? focusObj.group.subs.map((s) => ({ key: `s${s.categoryId}`, name: s.subName, amount: pi == null ? s.total : s.buckets[pi] }))
    : expGroups.map((g) => ({ key: g.groupName, name: g.groupName, amount: pi == null ? g.total : g.buckets[pi], drill: g.groupName }));
  const scope = pi == null ? { income: k.income, net: k.net, unc: uncOutTotal } : { income: periods[pi].income, net: periods[pi].net, unc: periods[pi].unc };
  const { pieces: rawPieces, denom: flowDenom } = flowPieces({ ...scope, items: pieceItems, top: 6, drilled: !!focusObj });
  const flowSegs: BarPiece[] = rawPieces.map((p) => ({
    ...p,
    color: p.kind === 'saved' ? 'var(--positive)' : p.kind === 'item' ? (focusObj ? subColor(subIdx!.get(p.key) ?? 0) : groupColorVar('expense', p.name)) : 'var(--text-3)',
    emoji: p.kind === 'saved' ? '💰' : p.kind === 'other' ? '📦' : p.kind === 'item' ? (focusObj ? getCategoryEmoji(p.name, focusObj.group.groupName) : getCategoryEmoji(p.name)) : '',
  }));
  const hoverPiece = flowSegs.find((p) => p.key === pieceHover) ?? null;
  const flowScope = pi == null ? range.label : periodTitleOf(pi);
  const flowDenomLabel = focusObj ? focusObj.group.groupName : flowSegs.some((p) => p.kind === 'saved') ? `Income ${dollars(flowDenom)}` : `Spent ${dollars(flowDenom)}`;

  // ── CHART ──
  const chartMode: 'both' | 'expense' | 'income' = focusObj ? (focusObj.group.type === 'income' ? 'income' : 'expense') : 'both';
  const chartColumns: ChartColumn[] = buckets.map((b, i) => focusObj
    ? { label: b.label, title: periodTitleOf(i), income: chartMode === 'income' ? focusObj.group.buckets[i] : 0, expenses: chartMode === 'expense' ? focusObj.group.buckets[i] : 0, unc: 0, net: 0, parts: focusObj.group.subs.map((s, j) => ({ name: s.subName, color: subColor(j), amount: s.buckets[i] })) }
    : { label: b.label, title: periodTitleOf(i), ...periods[i] });
  // The bar piece pointed at, as an amount per column; Other is every group not drawn as its own piece.
  const highlight = (() => {
    if (!hoverPiece || (hoverPiece.kind !== 'item' && hoverPiece.kind !== 'other')) return null;
    const lanes = focusObj ? focusObj.group.subs.map((s) => ({ key: `s${s.categoryId}`, buckets: s.buckets })) : expGroups.map((g) => ({ key: g.groupName, buckets: g.buckets }));
    const drawn = new Set(flowSegs.filter((p) => p.kind === 'item').map((p) => p.key));
    const hit = hoverPiece.kind === 'item' ? lanes.filter((l) => l.key === hoverPiece.key) : lanes.filter((l) => !drawn.has(l.key));
    return { color: hoverPiece.color, values: buckets.map((_, i) => hit.reduce((sum, l) => sum + (l.buckets[i] ?? 0), 0)) };
  })();
  const statsLine = (() => {
    if (focusObj) {
      const vals = focusObj.group.buckets;
      const hi = vals.reduce((m, v, i) => (v > vals[m] ? i : m), 0);
      return [{ text: 'Total ' }, { text: dollars(focusObj.group.total), bold: true }, { text: ` · Average ${dollars(nB ? focusObj.group.total / nB : 0)} / ${unit}` }, { text: ` · Highest ${buckets[hi]?.label ?? ''} ` }, { text: dollars(vals[hi] ?? 0), bold: true }];
    }
    if (nB === 0) return [];
    const fig = (i: number) => { const v = periods[i].net; return `${v < 0 ? '−' : '+'}${dollars(Math.abs(v))}`; };
    const out: { text: string; bold?: boolean; tone?: string }[] = [
      { text: `Saved in ` }, { text: `${saved.saved} of ${saved.count}`, bold: true }, { text: ` ${unit}s` },
      { text: ' · Best ' }, { text: `${buckets[saved.best!].label} ${fig(saved.best!)}`, bold: true, tone: periods[saved.best!].net >= 0 ? 'var(--positive)' : 'var(--negative)' },
    ];
    if (saved.worst != null) out.push({ text: ' · Worst ' }, { text: `${buckets[saved.worst].label} ${fig(saved.worst)}`, bold: true, tone: 'var(--negative)' });
    return out;
  })();
  const chartHint = `${isMobile ? 'Tap' : 'Click'} a ${unit} to ${isMobile ? 'show' : 'see'} ${focusObj ? 'its split' : isMobile ? 'it in the bar above' : 'where its money went in the bar above'}`;

  // ── CATEGORY BREAKDOWN sections (focus-aware) ──
  const secMeta = (label: string) => ({ collapsed: !!collapsed[label], toggle: () => setCollapsed((s) => ({ ...s, [label]: !s[label] })) });
  const gkeyOf = (secLabel: string, group: string) => `${secLabel}|${group}`;
  interface SumSub { key: string; name: string; emoji: string; amount: number; pct: number; color: string }
  interface SumRow { key: string; gkey: string; name: string; emoji: string; color: string; leaf: boolean; amount: number; pct: number; drill: string | null; subs: SumSub[] }
  interface SumSec { label: string; total: number; collapsed: boolean; toggle: () => void; rows: SumRow[] }
  let summarySecs: SumSec[];
  if (focusObj) {
    const g = focusObj.group; const meta = secMeta(g.groupName);
    summarySecs = [{ label: g.groupName, total: g.total, ...meta, rows: g.subs.map((s, i) => ({ key: `s${s.categoryId}`, gkey: '', name: s.subName, emoji: getCategoryEmoji(s.subName, g.groupName), color: subColor(i), leaf: true, amount: s.total, pct: g.total > 0 ? s.total / g.total : 0, drill: null, subs: [] })) }];
  } else {
    summarySecs = (['income', 'expenses'] as const).map((sk) => {
      const sec = sections[sk]; const meta = secMeta(sec.label);
      return { label: sec.label, total: sec.total, ...meta, rows: sec.groups.map((g) => ({
        key: g.groupName, gkey: gkeyOf(sec.label, g.groupName), name: g.groupName, emoji: getCategoryEmoji(g.groupName), color: groupColorVar(typeOfSection(sk), g.groupName), leaf: false, amount: g.total, pct: sec.total > 0 ? g.total / sec.total : 0,
        drill: g.subs.length > 0 ? g.groupName : null,
        subs: g.subs.length > 0 ? g.subs.map((s, i) => ({ key: `s${s.categoryId}`, name: s.subName, emoji: getCategoryEmoji(s.subName, g.groupName), amount: s.total, pct: g.total > 0 ? s.total / g.total : 0, color: subColor(i) })) : [],
      })) };
    });
  }

  // Timeline sections
  interface TLSub { key: string; name: string; emoji: string; cells: number[]; peak: number; total: number }
  interface TLRowIn { key: string; gkey: string; name: string; emoji: string; color: string; leaf: boolean; buckets: number[]; total: number; drill: string | null; subs: TLSub[] }
  interface TLRow { key: string; gkey: string; name: string; emoji: string; color: string; leaf: boolean; cells: number[]; peak: number; total: number; drill: string | null; subs: TLSub[] }
  interface TLSec { label: string; total: number; collapsed: boolean; toggle: () => void; subtotals: number[]; rows: TLRow[]; unc: { cells: number[]; peak: number; total: number } | null }
  const buildTL = (label: string, total: number, rows: TLRowIn[], unc: number[] = []): TLSec => {
    const meta = secMeta(label);
    const subtotals = new Array(nB).fill(0);
    rows.forEach((r) => r.buckets.forEach((v, i) => { subtotals[i] += v; }));
    unc.forEach((v, i) => { subtotals[i] += v; });
    const uncSum = unc.reduce((a, b) => a + b, 0);
    return { label, total, ...meta, subtotals, unc: uncSum > 0 ? { cells: unc, peak: Math.max(...unc, 0), total: uncSum } : null, rows: rows.map((r) => ({ key: r.key, gkey: r.gkey, name: r.name, emoji: r.emoji, color: r.color, leaf: r.leaf, cells: r.buckets, peak: Math.max(...r.buckets, 0), total: r.total, drill: r.drill, subs: r.subs })) };
  };
  let timelineSecs: TLSec[];
  if (focusObj) {
    const g = focusObj.group;
    timelineSecs = [buildTL(g.groupName, g.total, g.subs.map((s, i) => ({ key: `s${s.categoryId}`, gkey: '', name: s.subName, emoji: getCategoryEmoji(s.subName, g.groupName), color: subColor(i), leaf: true, buckets: s.buckets, total: s.total, drill: null, subs: [] })))];
  } else {
    timelineSecs = (['income', 'expenses'] as const).map((sk) => {
      const sec = sections[sk];
      return buildTL(sec.label, sec.total, sec.groups.map((g) => ({
        key: g.groupName, gkey: gkeyOf(sec.label, g.groupName), name: g.groupName, emoji: getCategoryEmoji(g.groupName), color: groupColorVar(typeOfSection(sk), g.groupName), leaf: false, buckets: g.buckets, total: g.total,
        drill: g.subs.length > 0 ? g.groupName : null,
        subs: g.subs.length > 0 ? g.subs.map((s) => ({ key: `s${s.categoryId}`, name: s.subName, emoji: getCategoryEmoji(s.subName, g.groupName), cells: s.buckets, peak: Math.max(...s.buckets, 0), total: s.total })) : [],
      })), sec.unc);
    });
  }
  const trendColMin = nB > 8 ? 62 : 78;

  // Phone Timeline: one month/week at a time beside the range total (same pattern as Budget Year).
  const tlToday = (() => { const t = ymd(new Date()); const i = buckets.findIndex((b) => t >= b.start && t <= b.end); return i < 0 ? nB - 1 : i; })();
  const tlIdx = Math.max(0, Math.min(nB - 1, tlPick ?? tlToday));
  const tlWeekly = weeklyB;
  const tlTitle = periodTitleOf(tlIdx);
  const tlRangeLabel = preset === 'custom'
    ? [range.start, range.end].map((d) => { const [y, m] = d.split('-').map(Number); return `${MFULL[m - 1].slice(0, 3)} ${y}`; }).join(' – ')
    : range.label;
  const tlShown = <T,>(a: T[]): T[] => (isMobile ? a.slice(tlIdx, tlIdx + 1) : a);
  const tlNameCol = isMobile ? 'flex-1 min-w-0' : 'w-[214px] shrink-0';
  const tlCellCls = isMobile ? 'w-[80px] shrink-0 text-right' : 'text-right';
  const tlCellStyle = isMobile ? undefined : { flex: '1 1 0', minWidth: trendColMin };
  const tlTotCls = isMobile ? 'w-[88px] shrink-0 text-right' : 'w-[104px] shrink-0 text-right';
  const tlPad = isMobile ? '11px 16px' : '11px 26px';
  const tlRowPad = isMobile ? '12px 16px' : '13px 26px';
  const tlMd = isMobile ? 'text-[15px]' : 'text-sm';
  const tlSm = isMobile ? 'text-[15px]' : 'text-[13px]';
  const tlNameCls = isMobile ? 'line-clamp-2 [overflow-wrap:break-word]' : 'truncate';
  const tlName = (name: string) => (isMobile ? name.split('/').flatMap((part, i, a) => (i < a.length - 1 ? [part, '/', <wbr key={i} />] : [part])) : name);

  // Per-group inline expand + expand-all/collapse-all (only meaningful when not focused).
  const toggleGroup = (gkey: string) => setExpandedGroups((s) => ({ ...s, [gkey]: !s[gkey] }));
  const allGroupKeys = focusObj ? [] : Object.values(sections).flatMap((sec) => sec.groups.filter((g) => g.subs.length > 0).map((g) => gkeyOf(sec.label, g.groupName)));
  const allGroupsExpanded = allGroupKeys.length > 0 && allGroupKeys.every((kk) => expandedGroups[kk]);
  const toggleAllGroups = () => { const next: Record<string, boolean> = {}; if (!allGroupsExpanded) allGroupKeys.forEach((kk) => { next[kk] = true; }); setExpandedGroups(next); };

  // ── TRANSACTIONS card (client group-by-day + sort) ──
  const dayGroups = (() => {
    const type = focusObj ? focusObj.group.type : filters.type === 'Income' ? 'income' : 'expense';
    // The server already orders the rows (date, then amount within a day for the amount sorts).
    const byDay = new Map<string, Txn[]>();
    for (const t of txns) { if (!byDay.has(t.date)) byDay.set(t.date, []); byDay.get(t.date)!.push(t); }
    const keys = Array.from(byDay.keys());
    return keys.map((key) => {
      const rows = byDay.get(key)!;
      const [yy, mm, dd] = key.split('-').map(Number);
      const total = rows.reduce((s, t) => s + t.amount, 0);
      return { key, label: `${MFULL[mm - 1]} ${dd}, ${yy}`, total, transfer: type === 'transfer' || focusContribution != null, rows };
    });
  })();

  const listState = txnListState(txnFailed, dayGroups.length, contribObj ? 'contribution' : focusGroup ? 'category' : null);
  const sortLabelMap: Record<SortId, string> = { date_desc: 'Newest', date_asc: 'Oldest', amt_desc: 'Highest', amt_asc: 'Lowest' };
  const sortOptions: { id: SortId; label: string }[] = [
    { id: 'date_desc', label: 'Date · new to old' }, { id: 'date_asc', label: 'Date · old to new' },
    { id: 'amt_desc', label: 'Amount · high to low' }, { id: 'amt_asc', label: 'Amount · low to high' },
  ];

  const catHint = focusObj ? `Sub-categories of ${focusObj.group.groupName}` : (catView === 'timeline' ? `Totals by ${nB > 0 && buckets[0].label.startsWith('Wk') ? 'week' : 'month'} · ${isMobile ? 'tap' : 'click'} a category to drill in` : `${isMobile ? 'Tap' : 'Click'} a category to drill into sub-categories`);
  const txnHint = txnFailed ? 'Couldn’t load this list' : pagingHint(txns.length, txnTotal) ?? (contribObj ? `Activity in ${contribObj.name} · ${txnTotal} transaction${txnTotal === 1 ? '' : 's'}` : focusGroup ? `Activity in ${focusGroup} · ${txnTotal} transaction${txnTotal === 1 ? '' : 's'}` : 'Recent activity across all categories');

  return (
    <div className="pb-16">
      {/* Hero */}
      {header}

      {/* KPI ROW */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-[22px]">
        {kpis.map((kp) => (
          <div key={kp.label} className="border border-line rounded-card bg-surface shadow-sm" style={{ padding: '20px 22px' }}>
            <div className="font-mono text-[11px] uppercase text-content-3 mb-3" style={{ letterSpacing: '.07em' }}>{kp.label}</div>
            <div className={`text-[28px] font-extrabold tabular-nums leading-none ${kp.color}`} style={{ letterSpacing: '-.02em' }}>{kp.value}</div>
            <div className={`mt-2.5 text-[13px] font-semibold ${kp.subColor}`}>{kp.sub}</div>
            <MiniBars values={miniByKpi[kp.label].values} tone={miniByKpi[kp.label].tone} />
          </div>
        ))}
      </div>

      <UncategorizedNotice totals={report.uncategorized} from={range.start} to={range.end} className="mb-[22px]" />

      {/* WHERE YOUR MONEY WENT: the Breakdown bar over the income and expenses chart */}
      <div className="border border-line rounded-card bg-surface shadow-sm mb-[22px] px-4 sm:px-[26px] pt-5 pb-[22px]">
        <div className="flex items-center justify-between gap-x-4 gap-y-2 mb-3.5 flex-wrap">
          <div className="flex items-center gap-3 min-w-0 flex-wrap">
            <h2 className="text-[17px] font-extrabold m-0">Where your money went</h2>
            {pi != null && (
              <button type="button" onClick={() => setPick(null)} aria-label={`Show ${range.label} again`} className="tap-grow inline-flex items-center gap-1.5 h-8 pl-3 pr-2 rounded-full text-[13px] font-bold text-primary" style={{ background: 'color-mix(in srgb, var(--primary) 12%, transparent)', border: '1px solid var(--primary)' }}>
                {periodTitleOf(pi)}
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
              </button>
            )}
          </div>
          <span className="text-[13px] text-content-3 tabular-nums">
            {hoverPiece
              ? <><span className="font-semibold text-content">{hoverPiece.name}</span> · {dollars(hoverPiece.amount)} · {(hoverPiece.pct * 100).toFixed(1)}%</>
              : <>{flowScope}{flowSegs.length > 0 && <> · {flowDenomLabel}</>}</>}
          </span>
        </div>

        {flowSegs.length > 0 ? (
          <MoneyFlowBar pieces={flowSegs} hovered={pieceHover} onHover={setPieceHover} onDrill={drillTo} height={isMobile ? 38 : 40} />
        ) : (
          <div className="text-center text-content-3 text-sm" style={{ padding: '10px 0' }}>
            {pi != null ? 'No spending in this period.' : 'No spending in this range.'}
            {pi == null && <NoAccountsPointer loaded={accountsLoaded} count={accounts.length} place="empty" className="mt-1" />}
          </div>
        )}

        {hasAnyMoney && (
          <div className="mt-4 pt-3.5 border-t border-line">
            <div className="text-[13px] text-content-3 mb-1 min-h-[20px]">
              {statsLine.map((t, i) => <span key={i} className={t.bold ? 'font-bold' : undefined} style={t.tone ? { color: t.tone } : t.bold ? { color: 'var(--text)' } : undefined}>{t.text}</span>)}
            </div>
            <IncomeExpenseChart columns={chartColumns} mode={chartMode} groupName={focusObj?.group.groupName} selected={pi}
              onSelect={(i) => setPick((cur) => (cur === i ? null : i))} highlight={highlight} isMobile={isMobile} hint={chartHint} />
          </div>
        )}
      </div>

      {/* CATEGORY BREAKDOWN */}
      <div className="border border-line rounded-card bg-surface overflow-hidden shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4 px-4 sm:px-[26px] pt-4 sm:pt-[18px] pb-4">
          <div className="min-w-0">
            <div className="text-[17px] font-extrabold">Category breakdown</div>
            <div className="text-[13px] text-content-3 mt-0.5">{catHint}</div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {allGroupKeys.length > 0 && (
              <button onClick={toggleAllGroups} className="tap-area text-[13px] font-semibold text-primary hover:text-primary-hover">{allGroupsExpanded ? 'Collapse all' : 'Expand all'}</button>
            )}
            <MiniToggle value={catView} onChange={(v) => setCatView(v as CatView)} options={[{ v: 'summary', l: 'Summary' }, { v: 'timeline', l: 'Timeline' }]} />
          </div>
        </div>

        {catView === 'summary' ? (
          <div className="border-t border-line">
            {summarySecs.map((sec) => (
              <div key={sec.label}>
                <div onClick={sec.toggle} className="flex items-center gap-2.5 bg-surface-2 border-b border-line cursor-pointer" style={{ padding: isMobile ? '12px 16px' : '12px 26px' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ transform: sec.collapsed ? 'rotate(0deg)' : 'rotate(90deg)', transition: 'transform .15s' }}><path d="m9 6 6 6-6 6" /></svg>
                  <span className="flex-1 text-xs font-bold uppercase text-content-2" style={{ letterSpacing: '.05em' }}>{sec.label}</span>
                  <span className="text-[15px] font-extrabold tabular-nums">{dollars(sec.total)}</span>
                </div>
                {!sec.collapsed && sec.rows.map((r) => {
                  const canExpand = r.subs.length > 0;
                  const open = canExpand && !!expandedGroups[r.gkey];
                  return (
                  <div key={r.key}>
                    <div onClick={() => r.drill && drillTo(r.drill)} className="flex items-center gap-3 border-b border-line" style={{ padding: isMobile ? '15px 16px' : '15px 26px', cursor: r.drill ? 'pointer' : 'default' }}>
                      {canExpand ? (
                        <button type="button" onClick={(e) => { e.stopPropagation(); toggleGroup(r.gkey); }} aria-label={open ? 'Collapse' : 'Expand'} className="tap-area shrink-0 w-6 h-6 -ml-1 flex items-center justify-center rounded-full text-content-3 hover:text-content hover:bg-surface-2">
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform .15s' }}><path d="m9 6 6 6-6 6" /></svg>
                        </button>
                      ) : <span className="shrink-0 w-6 -ml-1" />}
                      {r.leaf
                        ? <span className="shrink-0 text-base leading-none">{r.emoji}</span>
                        : <span className="shrink-0 w-3.5 h-3.5 rounded-[4px]" style={{ background: r.color }} />}
                      <div className={isMobile ? 'flex-1 min-w-0 flex flex-col gap-1.5' : 'contents'}>
                      <span className={`${isMobile ? `min-w-0 ${tlNameCls}` : 'w-[172px] shrink-0 truncate'} font-semibold text-[15px]`}>{tlName(r.name)}</span>
                      <div className={`${isMobile ? 'w-full' : 'flex-1'} h-2 rounded-full bg-surface-2 overflow-hidden`}><div className="h-full rounded-full" style={{ width: `${(r.pct * 100).toFixed(1)}%`, background: r.color }} /></div>
                      </div>
                      <span className={`${isMobile ? 'w-10' : 'w-14'} shrink-0 text-right text-[13px] text-content-3 tabular-nums`}>{(r.pct * 100).toFixed(0)}%</span>
                      <span className={`${isMobile ? 'min-w-[72px]' : 'w-24'} shrink-0 text-right font-bold text-[15px] tabular-nums`}>{dollars(r.amount)}</span>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={r.drill ? 'var(--text-3)' : 'transparent'} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="m9 6 6 6-6 6" /></svg>
                    </div>
                    {open && r.subs.map((sub) => (
                      <div key={sub.key} className="flex items-center gap-3 border-b border-line bg-surface-2/40" style={{ padding: isMobile ? '11px 16px 11px 40px' : '11px 26px 11px 64px' }}>
                        <span className="shrink-0 text-sm leading-none">{sub.emoji}</span>
                        <div className={isMobile ? 'flex-1 min-w-0 flex flex-col gap-1.5' : 'contents'}>
                        <span className={`${isMobile ? `min-w-0 ${tlNameCls}` : 'w-[150px] shrink-0 truncate'} text-sm text-content-2`}>{tlName(sub.name)}</span>
                        <div className={`${isMobile ? 'w-full' : 'flex-1'} h-1.5 rounded-full bg-surface overflow-hidden`}><div className="h-full rounded-full" style={{ width: `${(sub.pct * 100).toFixed(1)}%`, background: sub.color }} /></div>
                        </div>
                        <span className={`${isMobile ? 'w-10' : 'w-14'} shrink-0 text-right text-[13px] text-content-3 tabular-nums`}>{(sub.pct * 100).toFixed(0)}%</span>
                        <span className={`${isMobile ? 'min-w-[72px]' : 'w-24'} shrink-0 text-right font-semibold text-sm tabular-nums`}>{dollars(sub.amount)}</span>
                        <span className="shrink-0 w-4" />
                      </div>
                    ))}
                  </div>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <div className={isMobile ? 'border-t border-line' : 'border-t border-line overflow-x-auto'}>
            {isMobile && nB > 0 && (
              <MonthSwitcher title={tlTitle} subtitle={`${tlIdx + 1} of ${nB} · ${tlRangeLabel}`}
                prevLabel={tlWeekly ? 'Previous week' : 'Previous month'} nextLabel={tlWeekly ? 'Next week' : 'Next month'}
                onPrev={() => setTlPick(tlIdx - 1)} onNext={() => setTlPick(tlIdx + 1)}
                prevDisabled={tlIdx === 0} nextDisabled={tlIdx === nB - 1} />
            )}
            <div style={isMobile ? undefined : { minWidth: 'max-content' }}>
              <div className="flex items-center bg-surface-2 border-b border-line font-mono text-[11px] uppercase text-content-3" style={{ padding: tlPad, letterSpacing: '.06em' }}>
                <span className={tlNameCol}>Category</span>
                {tlShown(buckets).map((b, i) => <span key={i} className={isMobile ? `${tlCellCls} font-bold` : 'text-right'} style={isMobile ? { color: 'var(--primary)' } : tlCellStyle}>{b.label}</span>)}
                <span className={`${tlTotCls} text-content-2`}>Total</span>
              </div>
              {timelineSecs.map((sec) => (
                <div key={sec.label}>
                  <div onClick={sec.toggle} className="flex items-center bg-surface-2 border-b border-line cursor-pointer" style={{ padding: isMobile ? '11px 16px' : '11px 26px' }}>
                    <span className={`${tlNameCol} flex items-center gap-2.5`}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ transform: sec.collapsed ? 'rotate(0deg)' : 'rotate(90deg)', transition: 'transform .15s' }}><path d="m9 6 6 6-6 6" /></svg>
                      <span className="text-xs font-bold uppercase text-content-2" style={{ letterSpacing: '.05em' }}>{sec.label}</span>
                    </span>
                    {tlShown(sec.subtotals).map((t, i) => <span key={i} className={`${tlCellCls} ${tlSm} font-bold text-content-2 tabular-nums`} style={tlCellStyle}>{dollars(t)}</span>)}
                    <span className={`${tlTotCls} ${tlSm} font-extrabold tabular-nums`}>{dollars(sec.total)}</span>
                  </div>
                  {!sec.collapsed && sec.rows.map((r) => {
                    const canExpand = r.subs.length > 0;
                    const open = canExpand && !!expandedGroups[r.gkey];
                    return (
                    <div key={r.key}>
                      <div onClick={() => r.drill && drillTo(r.drill)} className="flex items-center border-b border-line" style={{ padding: tlRowPad, cursor: r.drill ? 'pointer' : 'default' }}>
                        <span className={`${tlNameCol} flex items-center gap-2 min-w-0`}>
                          {canExpand ? (
                            <button type="button" onClick={(e) => { e.stopPropagation(); toggleGroup(r.gkey); }} aria-label={open ? 'Collapse' : 'Expand'} className="tap-area shrink-0 w-5 h-5 -ml-0.5 flex items-center justify-center rounded-full text-content-3 hover:text-content hover:bg-surface">
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform .15s' }}><path d="m9 6 6 6-6 6" /></svg>
                            </button>
                          ) : <span className="shrink-0 w-5 -ml-0.5" />}
                          {r.leaf
                            ? <span className="shrink-0 text-[15px] leading-none">{r.emoji}</span>
                            : <span className="shrink-0 w-3.5 h-3.5 rounded-[4px]" style={{ background: r.color }} />}
                          <span className={`font-semibold ${tlMd} ${tlNameCls}`}>{tlName(r.name)}</span>
                        </span>
                        {tlShown(r.cells).map((v, i) => <span key={i} className={`${tlCellCls} ${tlMd} tabular-nums`} style={{ ...tlCellStyle, color: (v === r.peak && v > 0) ? 'var(--text)' : 'var(--text-2)', fontWeight: (v === r.peak && v > 0) ? 700 : 500 }}>{dollars(v)}</span>)}
                        <span className={`${tlTotCls} font-bold ${tlMd} tabular-nums`}>{dollars(r.total)}</span>
                      </div>
                      {open && r.subs.map((sub) => (
                        <div key={sub.key} className="flex items-center border-b border-line bg-surface-2/40" style={{ padding: isMobile ? '10px 16px' : '10px 26px' }}>
                          <span className={`${tlNameCol} flex items-center gap-2 min-w-0`} style={{ paddingLeft: 34 }}>
                            <span className="shrink-0 text-sm leading-none">{sub.emoji}</span>
                            <span className={`${tlMd} text-content-2 ${tlNameCls}`}>{tlName(sub.name)}</span>
                          </span>
                          {tlShown(sub.cells).map((v, i) => <span key={i} className={`${tlCellCls} ${tlSm} tabular-nums`} style={{ ...tlCellStyle, color: (v === sub.peak && v > 0) ? 'var(--text)' : 'var(--text-3)', fontWeight: (v === sub.peak && v > 0) ? 700 : 500 }}>{dollars(v)}</span>)}
                          <span className={`${tlTotCls} font-semibold ${tlSm} tabular-nums`}>{dollars(sub.total)}</span>
                        </div>
                      ))}
                    </div>
                    );
                  })}
                  {!sec.collapsed && sec.unc && (
                    <div className="flex items-center border-b border-line" style={{ padding: tlRowPad }}>
                      <span className={`${tlNameCol} flex items-center gap-2 min-w-0`}>
                        <span className="shrink-0 w-5 -ml-0.5" />
                        <span className="uncategorized-hatch shrink-0 w-3.5 h-3.5 rounded-[4px] border border-line-strong" aria-hidden="true" />
                        <span className={`font-semibold ${tlMd} text-content-2 ${tlNameCls}`}>Uncategorized</span>
                      </span>
                      {tlShown(sec.unc.cells).map((v, i) => <span key={i} className={`${tlCellCls} ${tlMd} tabular-nums`} style={{ ...tlCellStyle, color: (v === sec.unc!.peak && v > 0) ? 'var(--text)' : 'var(--text-2)', fontWeight: (v === sec.unc!.peak && v > 0) ? 700 : 500 }}>{dollars(v)}</span>)}
                      <span className={`${tlTotCls} font-bold ${tlMd} tabular-nums`}>{dollars(sec.unc.total)}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* CONTRIBUTIONS (not part of any total) */}
      <ContributionsCard contributions={report?.contributions ?? []} isMobile={isMobile} selectedId={contribObj ? contribObj.categoryId : null} onSelect={drillToContribution}
        timeline={{ buckets, index: tlIdx, title: tlTitle, subtitle: `${tlIdx + 1} of ${nB} · ${tlRangeLabel}`, weekly: tlWeekly, colMin: trendColMin, onPrev: () => setTlPick(tlIdx - 1), onNext: () => setTlPick(tlIdx + 1) }} />

      {/* TRANSACTIONS */}
      <div className="mt-[22px] border border-line rounded-card bg-surface overflow-hidden shadow-sm">
        <div className="flex items-center justify-between gap-4 px-4 sm:px-[26px] pt-4 sm:pt-[18px] pb-4">
          <div className="min-w-0">
            <div className="text-[17px] font-extrabold">Transactions</div>
            <div className="text-[13px] text-content-3 mt-0.5">{txnHint}</div>
          </div>
          <div className="relative shrink-0">
            <button onClick={() => setSortOpen((o) => !o)} className="tap-grow flex items-center gap-2 h-[38px] px-3.5 bg-surface-2 rounded-[10px] text-[13px] font-semibold" style={{ border: `1px solid ${sortOpen ? 'var(--primary)' : 'var(--line)'}` }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-2)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7 4v16M7 20l-3-3M7 4l3 3M17 20V4M17 4l3 3M17 20l-3-3" /></svg>
              {sortLabelMap[txnSort]}
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            {sortOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setSortOpen(false)} />
                <div className="absolute top-11 right-0 z-50 w-[236px] bg-elevated border border-line-strong rounded-[12px] shadow-md p-1.5">
                  {sortOptions.map((o) => (
                    <div key={o.id} onClick={() => { setTxnSort(o.id); setSortOpen(false); }} className="flex items-center gap-2.5 px-3 py-2.5 rounded-[9px] text-sm cursor-pointer" style={{ color: txnSort === o.id ? 'var(--text)' : 'var(--text-2)', background: txnSort === o.id ? 'var(--surface-2)' : 'transparent' }}>
                      <span className="w-4 shrink-0 flex items-center justify-center">{txnSort === o.id && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--primary)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>}</span>
                      {o.label}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
        <div className="border-t border-line">
          {listState.kind === 'error' ? (
            <div role="alert" className="flex flex-col items-center gap-3 text-center text-content-3 text-sm" style={{ padding: '36px' }}>
              <span>Couldn’t load these transactions. Check your connection, then try again.</span>
              <Button variant="secondary" onClick={() => setTxnReload((n) => n + 1)}>Try again</Button>
            </div>
          ) : listState.kind === 'empty' ? (
            <div className="text-center text-content-3 text-sm" style={{ padding: '36px' }}>{listState.text}</div>
          ) : dayGroups.map((g) => (
            <div key={g.key}>
              <div className="flex items-center justify-between bg-surface-2 border-b border-line" style={{ padding: '9px 26px' }}>
                <span className="text-[13px] font-semibold text-content-2">{g.label}</span>
                <Money amount={g.total} transfer={g.transfer} className="font-mono text-[12px]" />
              </div>
              {g.rows.map((t) => {
                const vendor = t.merchant?.name || t.description || '—';
                const hue = subColor((vendor.charCodeAt(0) || 0));
                const amt = <Money amount={t.amount} transfer={t.category?.type === 'transfer'} />;
                if (isMobile) {
                  return (
                    <ListRow key={t.rowKey ?? t.id} className="border-t-0 border-b"
                      avatar={{ name: vendor, src: t.merchant?.logoUrl, color: t.merchant?.logoUrl ? undefined : hue, size: 34 }}
                      title={vendor}
                      subtitle={<><span className="shrink-0 text-[13px] leading-none">{getCategoryEmoji(t.category?.subName ?? t.category?.groupName, t.category?.groupName)}</span><span className="truncate">{t.category?.subName ?? 'Uncategorized'}</span></>}
                      amount={amt}
                      meta={t.route ?? (t.account ? accountShortName(t.account) : undefined)} />
                  );
                }
                return (
                  <div key={t.rowKey ?? t.id} className="flex items-center gap-3.5 border-b border-line" style={{ padding: '0 26px', height: 44 }}>
                    <VendorAvatar name={vendor} src={t.merchant?.logoUrl || undefined} color={t.merchant?.logoUrl ? undefined : hue} size={26} />
                    <div className="min-w-0 font-semibold text-[15px] truncate" style={{ flex: 1.4 }}>{vendor}</div>
                    <div className="flex-1 min-w-0 flex items-center gap-2.5 text-[13px] text-content-2">
                      <span className="shrink-0 text-[15px] leading-none">{getCategoryEmoji(t.category?.subName ?? t.category?.groupName, t.category?.groupName)}</span>
                      <span className="truncate">{t.category?.subName ?? 'Uncategorized'}</span>
                    </div>
                    <div className="flex-1 min-w-0 text-[13px] text-content-3 hidden md:flex items-center gap-1.5">
                      {t.account && !t.route && <VendorAvatar name={t.account.name} src={t.account.logoUrl || undefined} color={t.account.color || 'var(--c-blue)'} size={16} />}
                      <span className="truncate">{t.route ?? (t.account ? `${t.account.name}${t.account.lastFour ? ` (…${t.account.lastFour})` : ''}` : '—')}</span>
                    </div>
                    <div className="min-w-[118px] shrink-0 text-right font-bold text-[15px]">{amt}</div>
                  </div>
                );
              })}
            </div>
          ))}
          {hasMoreTxns(txns.length, txnTotal) && (
            <div className="flex justify-center px-4 py-4">
              <button type="button" onClick={showMoreTxns} disabled={loadingMore} aria-busy={loadingMore}
                className="inline-flex items-center justify-center gap-2 h-11 md:h-10 px-5 rounded-[11px] bg-surface-2 border border-line-strong text-content font-semibold text-sm">
                {loadingMore && <svg className="animate-spin" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.6" /></svg>}
                Show 50 more
              </button>
            </div>
          )}
        </div>
      </div>

      {/* DRILL-DOWN STICKY PILL: a Contributions row */}
      {contribObj && (
        <div className="fixed left-1/2 bottom-7 z-[60] flex items-center gap-3 rounded-full bg-elevated" style={{ transform: 'translateX(-50%)', padding: '9px 10px 9px 18px', border: '2px solid var(--primary)', boxShadow: '0 10px 34px rgba(0,0,0,.5), 0 0 0 4px color-mix(in srgb, var(--primary) 22%, transparent)', maxWidth: 'calc(100vw - 48px)' }}>
          <span className="w-2.5 h-2.5 shrink-0 rounded-[3px]" style={{ background: 'var(--text-3)' }} />
          <span className="min-w-0 flex flex-col md:flex-row md:items-center md:gap-3">
            <span className="flex items-center gap-1.5 md:gap-3 min-w-0">
              <span className="text-[13px] text-content-3 font-semibold shrink-0">Contributions</span>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="m9 6 6 6-6 6" /></svg>
              <span className="text-sm font-extrabold truncate">{contribObj.name}</span>
            </span>
            <span className="text-[13px] text-content-2 tabular-nums whitespace-nowrap">{dollars(contribObj.totalPutIn)} put in · {dollars(contribObj.totalTakenOut)} taken out</span>
          </span>
          <button onClick={clearFocus} title="Clear drill-down" aria-label="Clear drill-down" className="tap-grow-sq shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-full" style={{ border: '1px solid var(--negative)', color: 'var(--negative)', background: 'color-mix(in srgb, var(--negative) 12%, transparent)' }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </div>
      )}

      {/* DRILL-DOWN STICKY PILL */}
      {focusObj && (
        <div className="fixed left-1/2 bottom-7 z-[60] flex items-center gap-3 rounded-full bg-elevated" style={{ transform: 'translateX(-50%)', padding: '9px 10px 9px 18px', border: '2px solid var(--primary)', boxShadow: '0 10px 34px rgba(0,0,0,.5), 0 0 0 4px color-mix(in srgb, var(--primary) 22%, transparent)', maxWidth: 'calc(100vw - 48px)' }}>
          <span className="w-2.5 h-2.5 shrink-0 rounded-[3px]" style={{ background: focusObj.group.type === 'income' ? 'var(--positive)' : groupColorVar(focusObj.group.type, focusObj.group.groupName) }} />
          <span className="text-[13px] text-content-3 font-semibold">{focusObj.section.label}</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="m9 6 6 6-6 6" /></svg>
          <span className="text-sm font-extrabold truncate">{focusObj.group.groupName}</span>
          <span className="text-[13px] text-content-2 tabular-nums">{dollars(focusObj.group.total)} · {focusObj.section.total > 0 ? Math.round(focusObj.group.total / focusObj.section.total * 100) : 0}% of {focusObj.section.label.toLowerCase()}</span>
          <button onClick={clearFocus} title="Clear drill-down" className="tap-grow-sq shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-full" style={{ border: '1px solid var(--negative)', color: 'var(--negative)', background: 'color-mix(in srgb, var(--negative) 12%, transparent)' }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </div>
      )}
    </div>
  );
}

// ── Small segmented toggle (design's inline pill toggle) ──
function MiniToggle({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { v: string; l: string }[] }) {
  return (
    <div className="flex max-md:min-h-11 bg-surface-2 border border-line rounded-[10px] p-[3px] gap-0.5 shrink-0">
      {options.map((o) => {
        const on = value === o.v;
        return <button key={o.v} onClick={() => onChange(o.v)} className="relative max-md:inline-flex max-md:items-center max-md:justify-center max-md:after:content-[''] max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-1 px-3.5 py-1.5 rounded-lg text-[13px] font-semibold" style={{ color: on ? 'var(--text)' : 'var(--text-3)', background: on ? 'var(--elevated)' : 'transparent', boxShadow: on ? 'var(--shadow-sm)' : 'none' }}>{o.l}</button>;
      })}
    </div>
  );
}
