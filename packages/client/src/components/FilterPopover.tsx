import { useEffect, useRef, useState } from 'react';
import { getCategoryEmoji, useCategoryEmojis } from '../lib/categoryMeta';
import { VendorAvatar } from './primitives';
import { type FilterDraft, REFUND_FILTERS, filterDraftCount, filterSectionCount, isSearchableSection, visibleFilterSections, type FilterSection } from './filterModel';
import Popover from './Popover';
import BottomSheet from './BottomSheet';
import { useIsMobile } from '../hooks/useIsMobile';

interface AccountOpt { id: number | string; name: string; last_four?: string | null; lastFour?: string | null; avatar_url?: string | null; classification?: string | null; institutionRef?: { logo_url: string | null; color: string | null } | null }
interface MerchantOpt { id: number; name: string; txn_count?: number; logo_url?: string | null }
interface CategoryGroup { group: string; subs: { id: number; sub: string }[] }
interface CategoryRow { id: number; group_name: string; sub_name: string }

const accountLabel = (a: AccountOpt) => { const lf = a.lastFour ?? a.last_four; return lf ? `${a.name} (${lf})` : a.name; };
// Same order and wording as the rest of the app (see components/import/types.ts).
const ACCOUNT_SECTIONS: { key: string; label: string }[] = [
  { key: 'liquid', label: 'Liquid' },
  { key: 'investment', label: 'Investments' },
  { key: 'liability', label: 'Liabilities' },
];
const sectionOf = (a: AccountOpt) => (ACCOUNT_SECTIONS.some((s) => s.key === a.classification) ? a.classification! : 'liquid');
const Chk = ({ on }: { on: boolean }) => (
  <span className="w-[19px] h-[19px] shrink-0 rounded-[6px] border-[1.5px] flex items-center justify-center" style={{ borderColor: on ? 'var(--primary)' : 'var(--line-strong)', background: on ? 'var(--primary)' : 'transparent' }}>
    {on && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--on-primary)" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12l5 5L20 6" /></svg>}
  </span>
);
const CountBadge = ({ n }: { n: number }) => n > 0 ? (
  <span aria-label={`${n} selected`} className="inline-flex items-center justify-center min-w-5 h-5 px-1.5 rounded-full text-xs font-bold tabular-nums text-primary" style={{ background: 'color-mix(in srgb, var(--primary) 14%, transparent)' }}>{n}</span>
) : null;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-primary';
/** A checklist row: a real checkbox button, so Tab reaches it and Space/Enter toggles it. */
const CheckRow = ({ on, onToggle, className, children }: { on: boolean; onToggle: () => void; className: string; children: React.ReactNode }) => (
  <button type="button" role="checkbox" aria-checked={on} onClick={onToggle} className={`${className} max-md:min-h-11 w-full text-left ${FOCUS}`}>{children}</button>
);
const RemoveBtn = ({ onClick }: { onClick: () => void }) => (
  <button onClick={onClick} aria-label="Remove" className={`text-content-3 hover:text-content shrink-0 rounded ${FOCUS}`}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="10" /><path d="M15 9l-6 6M9 9l6 6" /></svg></button>
);

/**
 * The app-wide filter popover. Renders a backdrop + the popover positioned
 * `absolute top-12 right-0`; wrap the trigger button in a `relative` element.
 * Controlled via `draft` / `setDraft` (the canonical FilterDraft); the caller
 * maps the applied draft to its own query params on Apply.
 */
export default function FilterPopover({
  draft, setDraft, categoryGroups, accounts, merchants, categories,
  search, setSearch, tab, setTab, onClear, onCancel, onApply, showNeedsReview = false, refundCounts, sections,
}: {
  draft: FilterDraft;
  setDraft: React.Dispatch<React.SetStateAction<FilterDraft>>;
  categoryGroups: CategoryGroup[];
  accounts: AccountOpt[];
  merchants: MerchantOpt[];
  categories: CategoryRow[];
  search: string; setSearch: (s: string) => void;
  tab: string; setTab: (t: string) => void;
  onClear: () => void; onCancel: () => void; onApply: () => void;
  showNeedsReview?: boolean; // Transactions opts in to the "Needs review" dimension
  refundCounts?: Record<'need' | 'paired' | 'unpaired', number>; // Transactions opts in to the Refunds section
  sections?: FilterSection[]; // show only these sections (default: all); `tab` must be one of them
}) {
  const isMobile = useIsMobile();
  useCategoryEmojis(); // re-render when stored category emojis load/change
  // Reports has nothing under "Other" — only Transactions offers the needs-review flag.
  const NAV = visibleFilterSections(sections, showNeedsReview, !!refundCounts);
  // Phone type picker: a dropdown under the search box.
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    // Escape closes the menu only, not the sheet: capture it before the dialog's own handler.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation(); e.preventDefault();
      setMenuOpen(false); triggerRef.current?.focus();
    };
    const onPress = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setMenuOpen(false);
      // The tap only dismisses the menu: swallow its click so it can't also hit the scrim and close the sheet.
      const swallow = (ev: MouseEvent) => { ev.stopPropagation(); ev.preventDefault(); };
      document.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', swallow, true), 400);
    };
    menuRef.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPress, true);
    return () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onPress, true); };
  }, [menuOpen]);
  const chooseSection = (n: FilterSection) => { setTab(n); setSearch(''); setMenuOpen(false); triggerRef.current?.focus(); };
  const toggleCategory = (token: string) => setDraft((d) => ({ ...d, category: d.category.includes(token) ? d.category.filter((v) => v !== token) : [...d.category, token] }));
  const toggleGroup = (subs: { id: number }[]) => setDraft((d) => {
    const tokens = subs.map((s) => `sub:${s.id}`);
    const all = tokens.length > 0 && tokens.every((t) => d.category.includes(t));
    return { ...d, category: all ? d.category.filter((c) => !tokens.includes(c)) : [...new Set([...d.category, ...tokens])] };
  });
  const toggleMerchant = (id: string) => setDraft((d) => ({ ...d, merchant: d.merchant.includes(id) ? d.merchant.filter((v) => v !== id) : [...d.merchant, id] }));
  const toggleAccount = (id: string) => setDraft((d) => ({ ...d, account: d.account.includes(id) ? d.account.filter((v) => v !== id) : [...d.account, id] }));
  /** Group checkbox: check the whole section, or clear it when it's already full. */
  const toggleAccountSection = (ids: string[]) => setDraft((d) => {
    const all = ids.length > 0 && ids.every((id) => d.account.includes(id));
    return { ...d, account: all ? d.account.filter((id) => !ids.includes(id)) : [...new Set([...d.account, ...ids])] };
  });
  const q = search.trim().toLowerCase();
  const count = filterDraftCount(draft);

  // "Select all" bulk toggles for the multi-select checklists.
  const visibleCatTokens = categoryGroups.flatMap((g) => (q ? g.subs.filter((s) => `${s.sub} ${g.group}`.toLowerCase().includes(q)) : g.subs)).map((s) => `sub:${s.id}`);
  const visibleMerchantIds = merchants.filter((m) => !q || m.name.toLowerCase().includes(q)).map((m) => m.id.toString());
  const catAllChecked = visibleCatTokens.length > 0 && visibleCatTokens.every((t) => draft.category.includes(t));
  const merAllChecked = visibleMerchantIds.length > 0 && visibleMerchantIds.every((id) => draft.merchant.includes(id));
  const toggleAllCategories = () => setDraft((d) => ({ ...d, category: catAllChecked ? d.category.filter((x) => !visibleCatTokens.includes(x)) : [...new Set([...d.category, ...visibleCatTokens])] }));
  const toggleAllMerchants = () => setDraft((d) => ({ ...d, merchant: merAllChecked ? d.merchant.filter((x) => !visibleMerchantIds.includes(x)) : [...new Set([...d.merchant, ...visibleMerchantIds])] }));

  // Accounts, bucketed by classification. Search filters the members; a section
  // with no surviving member is dropped so its group checkbox can't select rows
  // that aren't on screen.
  const visibleAccounts = accounts.filter((a) => !q || accountLabel(a).toLowerCase().includes(q));
  const accountSections = ACCOUNT_SECTIONS
    .map((sec) => ({ ...sec, rows: visibleAccounts.filter((a) => sectionOf(a) === sec.key) }))
    .filter((sec) => sec.rows.length > 0);
  const visibleAccountIds = visibleAccounts.map((a) => a.id.toString());
  const acctAllChecked = visibleAccountIds.length > 0 && visibleAccountIds.every((id) => draft.account.includes(id));

  const header = (
        <div className="flex flex-col md:flex-row border-b border-line">
          <div className="hidden md:block md:w-[170px] shrink-0 px-5 py-[18px] text-base font-extrabold tracking-tight border-b md:border-b-0 md:border-r border-line">Filters</div>
          <div className="flex-1 flex items-center gap-2.5 px-5 border-b md:border-b-0 md:border-r border-line">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            <input value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search filters" placeholder={`Search ${tab.toLowerCase()}…`} className="no-focus-ring flex-1 h-12 bg-transparent outline-none text-sm text-content" />
          </div>
          <div className="md:w-[240px] shrink-0 px-5 py-3 md:py-0 flex items-center text-sm font-semibold text-content-2">{count} filter{count === 1 ? '' : 's'} selected</div>
        </div>
  );
  const navTabs = (
          <div className="md:w-[170px] shrink-0 px-5 py-3 md:p-3 border-b md:border-b-0 md:border-r border-line flex flex-row flex-wrap md:flex-nowrap md:flex-col gap-0.5 md:overflow-x-auto">
            {NAV.map((n) => {
              const active = tab === n;
              return <button key={n} onClick={() => { setTab(n); setSearch(''); }} className={`px-4 h-11 md:h-auto md:px-3.5 md:py-2.5 rounded-[9px] text-sm font-semibold text-left ${FOCUS}`} style={{ color: active ? 'var(--primary)' : 'var(--text)', background: active ? 'color-mix(in srgb, var(--primary) 10%, transparent)' : 'transparent' }}>{n}</button>;
            })}
          </div>
  );
  const listPane = (
          <div className="flex-1 px-5 py-3 md:p-3 md:border-r border-line md:overflow-auto md:max-h-[440px]">
            {tab === 'Categories' && visibleCatTokens.length > 0 && (
              <CheckRow on={catAllChecked} onToggle={toggleAllCategories} className="flex items-center gap-3 px-1 py-2 mb-1 border-b border-line rounded-lg hover:bg-surface-2 text-sm font-semibold text-content-2"><Chk on={catAllChecked} />Select all</CheckRow>
            )}
            {tab === 'Merchants' && visibleMerchantIds.length > 0 && (
              <CheckRow on={merAllChecked} onToggle={toggleAllMerchants} className="flex items-center gap-3 px-1 py-2 mb-1 border-b border-line rounded-lg hover:bg-surface-2 text-sm font-semibold text-content-2"><Chk on={merAllChecked} />Select all</CheckRow>
            )}
            {tab === 'Categories' && q && !categoryGroups.some((g) => g.group.toLowerCase().includes(q) || g.subs.some((s) => `${s.sub} ${g.group}`.toLowerCase().includes(q))) && (
              <div className="flex items-center justify-center h-full py-4 md:py-0 md:min-h-[320px] px-3 text-content-3 text-sm"><span className="block truncate">Nothing matches “{search.trim()}”</span></div>
            )}
            {tab === 'Categories' && categoryGroups.map((g) => {
              const gChecked = g.subs.length > 0 && g.subs.every((s) => draft.category.includes(`sub:${s.id}`));
              const subs = q ? g.subs.filter((s) => `${s.sub} ${g.group}`.toLowerCase().includes(q)) : g.subs;
              if (q && subs.length === 0 && !g.group.toLowerCase().includes(q)) return null;
              return (
                <div key={g.group} className="mb-1">
                  <CheckRow on={gChecked} onToggle={() => toggleGroup(g.subs)} className="flex items-center gap-3 px-1 py-2 rounded-lg hover:bg-surface-2 text-sm font-semibold"><Chk on={gChecked} />{g.group}</CheckRow>
                  {subs.map((s) => (
                    <CheckRow key={s.id} on={draft.category.includes(`sub:${s.id}`)} onToggle={() => toggleCategory(`sub:${s.id}`)} className="flex items-center gap-3 pl-8 pr-1 py-2 rounded-lg hover:bg-surface-2 text-[13px]"><Chk on={draft.category.includes(`sub:${s.id}`)} />{s.sub}</CheckRow>
                  ))}
                </div>
              );
            })}
            {tab === 'Accounts' && (
              accountSections.length === 0 ? (
                <div className="flex items-center justify-center h-full py-4 md:py-0 md:min-h-[320px] text-content-3 text-sm">{search.trim() ? <span className="block truncate">Nothing matches “{search.trim()}”</span> : 'No accounts match'}</div>
              ) : (
                <>
                  <CheckRow on={acctAllChecked} onToggle={() => setDraft((d) => ({ ...d, account: acctAllChecked ? d.account.filter((id) => !visibleAccountIds.includes(id)) : [...new Set([...d.account, ...visibleAccountIds])] }))} className="flex items-center gap-3 px-1 py-2 mb-1 border-b border-line rounded-lg hover:bg-surface-2 text-sm font-semibold text-content-2"><Chk on={acctAllChecked} />Select all</CheckRow>
                  {accountSections.map((sec) => {
                    const ids = sec.rows.map((a) => a.id.toString());
                    const secChecked = ids.every((id) => draft.account.includes(id));
                    return (
                      <div key={sec.key} className="mb-1">
                        <CheckRow on={secChecked} onToggle={() => toggleAccountSection(ids)} className="flex items-center gap-3 px-1 py-2 rounded-lg hover:bg-surface-2 text-sm font-semibold">
                          <Chk on={secChecked} />
                          <span className="flex-1">{sec.label}</span>
                          <span className="text-content-3 text-[13px] tabular-nums shrink-0">{sec.rows.length}</span>
                        </CheckRow>
                        {sec.rows.map((a) => (
                          <CheckRow key={a.id} on={draft.account.includes(a.id.toString())} onToggle={() => toggleAccount(a.id.toString())} className="flex items-center gap-3 pl-8 pr-1 py-2 rounded-lg hover:bg-surface-2 text-[13px]">
                            <Chk on={draft.account.includes(a.id.toString())} />
                            <VendorAvatar name={a.name} src={(a.avatar_url || a.institutionRef?.logo_url) || undefined} color={a.institutionRef?.color || 'var(--c-blue)'} size={18} />
                            <span className="flex-1 truncate">{accountLabel(a)}</span>
                          </CheckRow>
                        ))}
                      </div>
                    );
                  })}
                </>
              )
            )}
            {tab === 'Amount' && (
              <div className="px-1">
                <div className="font-mono text-[11px] uppercase tracking-wide text-content-3 mb-1.5">Amount</div>
                {([['gt', 'Greater than…'], ['lt', 'Less than…'], ['eq', 'Equal to…'], ['bt', 'Between…']] as [string, string][]).map(([op, label]) => (
                  <div key={op}>
                    <CheckRow on={draft.op === op} onToggle={() => setDraft((d) => ({ ...d, op: d.op === op ? '' : op }))} className="flex items-center gap-3 py-2 text-[15px]"><Chk on={draft.op === op} />{label}</CheckRow>
                    {draft.op === op && op !== 'bt' && (
                      <div className="pl-8 pb-2"><input value={draft.val} onChange={(e) => setDraft((d) => ({ ...d, val: e.target.value.replace(/[^0-9.]/g, '') }))} inputMode="decimal" placeholder="$10" className="w-full h-[46px] px-4 rounded-[11px] bg-surface border border-line text-content text-[15px] tabular-nums outline-none" /></div>
                    )}
                    {draft.op === op && op === 'bt' && (
                      <div className="flex items-center gap-2.5 pl-8 pb-2">
                        <input value={draft.min} onChange={(e) => setDraft((d) => ({ ...d, min: e.target.value.replace(/[^0-9.]/g, '') }))} inputMode="decimal" placeholder="Min" className="flex-1 min-w-0 h-[46px] px-4 rounded-[11px] bg-surface border border-line text-content text-[15px] tabular-nums outline-none" />
                        <span className="text-content-3 text-sm">to</span>
                        <input value={draft.max} onChange={(e) => setDraft((d) => ({ ...d, max: e.target.value.replace(/[^0-9.]/g, '') }))} inputMode="decimal" placeholder="Max" className="flex-1 min-w-0 h-[46px] px-4 rounded-[11px] bg-surface border border-line text-content text-[15px] tabular-nums outline-none" />
                      </div>
                    )}
                  </div>
                ))}
                <div className="font-mono text-[11px] uppercase tracking-wide text-content-3 mt-3.5 mb-1.5">Type</div>
                {([['Expense', 'Debits only'], ['Income', 'Credits only']] as [string, string][]).map(([val, label]) => (
                  <CheckRow key={val} on={draft.type === val} onToggle={() => setDraft((d) => ({ ...d, type: d.type === val ? 'All' : val }))} className="flex items-center gap-3 py-2 text-[15px]"><Chk on={draft.type === val} />{label}</CheckRow>
                ))}
              </div>
            )}
            {tab === 'Merchants' && (
              merchants.length === 0 ? (
                <div className="flex items-center justify-center h-full py-4 md:py-0 md:min-h-[320px] text-content-3 text-sm">No merchants yet</div>
              ) : (
                q && !merchants.some((m) => m.name.toLowerCase().includes(q)) ? (
                  <div className="flex items-center justify-center h-full py-4 md:py-0 md:min-h-[320px] px-3 text-content-3 text-sm"><span className="block truncate">Nothing matches “{search.trim()}”</span></div>
                ) : merchants.filter((m) => !q || m.name.toLowerCase().includes(q)).map((m) => (
                  <CheckRow key={m.id} on={draft.merchant.includes(m.id.toString())} onToggle={() => toggleMerchant(m.id.toString())} className="flex items-center gap-3 px-1 py-2 rounded-lg hover:bg-surface-2 text-[15px]">
                    <Chk on={draft.merchant.includes(m.id.toString())} />
                    <VendorAvatar name={m.name} src={m.logo_url || undefined} color={'var(--c-blue)'} size={18} />
                    <span className="flex-1 truncate">{m.name}</span>
                    {m.txn_count !== undefined && <span className="text-content-3 text-[13px] tabular-nums shrink-0">{m.txn_count}</span>}
                  </CheckRow>
                ))
              )
            )}
            {tab === 'Refunds' && refundCounts && (
              <div className="py-2">
                {REFUND_FILTERS.map((f) => {
                  const on = !!draft.refunds?.includes(f.key);
                  return (
                    <CheckRow key={f.key} on={on} onToggle={() => setDraft((d) => ({ ...d, refunds: on ? (d.refunds ?? []).filter((k) => k !== f.key) : [...(d.refunds ?? []), f.key] }))}
                      className="flex items-start gap-3 px-1 py-2 rounded-lg hover:bg-surface-2 text-[15px]">
                      <span className="pt-0.5"><Chk on={on} /></span>
                      <span className="flex-1 min-w-0">
                        <span className="block">{f.label}</span>
                        <span className="block text-[13px] text-content-3 leading-snug">{f.hint}</span>
                      </span>
                      <span className="text-content-3 text-[13px] tabular-nums shrink-0">{refundCounts[f.key]}</span>
                    </CheckRow>
                  );
                })}
              </div>
            )}
            {tab === 'Other' && showNeedsReview && (
              <div className="py-2">
                <button type="button" role="checkbox" aria-checked={!!draft.needsReview} onClick={() => setDraft((d) => ({ ...d, needsReview: !d.needsReview }))} className={`flex items-center gap-3 w-full text-left px-1 py-2 rounded-lg hover:bg-surface-2 text-[15px] ${FOCUS}`}>
                  <Chk on={!!draft.needsReview} /><span className="flex-1">To review only</span>
                </button>
                <p className="px-1 pt-1 text-[13px] text-content-3 leading-snug">Transactions auto-categorized with low confidence, or left uncategorized on import.</p>
              </div>
            )}
          </div>
  );
  const selectedPane = (
          <div className="md:w-[240px] shrink-0 px-5 py-4 md:p-4 border-t md:border-t-0 border-line md:overflow-auto md:max-h-[440px]">
            {count === 0 ? (
              <div className="text-content-3 text-sm">No filters selected yet.</div>
            ) : (
              <div className="flex flex-col gap-4">
                {draft.category.filter((c) => c.startsWith('sub:')).length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Categories</span><button onClick={() => setDraft((d) => ({ ...d, category: [] }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    {draft.category.filter((c) => c.startsWith('sub:')).map((c) => {
                      const cat = categories.find((x) => x.id === Number(c.slice(4)));
                      return (
                        <div key={c} className="flex items-center gap-2 py-1.5 text-sm">
                          <span className="text-[15px] leading-none">{getCategoryEmoji(cat?.sub_name, cat?.group_name)}</span>
                          <span className="flex-1 truncate">{cat?.sub_name ?? c}</span>
                          <RemoveBtn onClick={() => toggleCategory(c)} />
                        </div>
                      );
                    })}
                  </div>
                )}
                {draft.merchant.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Merchants</span><button onClick={() => setDraft((d) => ({ ...d, merchant: [] }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    {draft.merchant.map((mid) => {
                      const m = merchants.find((x) => x.id.toString() === mid);
                      return (
                        <div key={mid} className="flex items-center gap-2 py-1.5 text-sm">
                          <span className="flex-1 truncate">{m?.name ?? mid}</span>
                          <RemoveBtn onClick={() => toggleMerchant(mid)} />
                        </div>
                      );
                    })}
                  </div>
                )}
                {draft.account.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Accounts</span><button onClick={() => setDraft((d) => ({ ...d, account: [] }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    {draft.account.map((aid) => {
                      const a = accounts.find((x) => x.id.toString() === aid);
                      return (
                        <div key={aid} className="flex items-center gap-2 py-1.5 text-sm">
                          <span className="flex-1 truncate">{a ? accountLabel(a) : aid}</span>
                          <RemoveBtn onClick={() => toggleAccount(aid)} />
                        </div>
                      );
                    })}
                  </div>
                )}
                {draft.op && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Amount</span><button onClick={() => setDraft((d) => ({ ...d, op: '', val: '', min: '', max: '' }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    <div className="flex items-center gap-2 py-1.5 text-sm"><span className="flex-1 truncate">{draft.op === 'gt' ? `Greater than $${draft.val || '0'}` : draft.op === 'lt' ? `Less than $${draft.val || '0'}` : draft.op === 'eq' ? `Equal to $${draft.val || '0'}` : `$${draft.min || '0'} – $${draft.max || '0'}`}</span><RemoveBtn onClick={() => setDraft((d) => ({ ...d, op: '', val: '', min: '', max: '' }))} /></div>
                  </div>
                )}
                {draft.type !== 'All' && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Type</span><button onClick={() => setDraft((d) => ({ ...d, type: 'All' }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    <div className="flex items-center gap-2 py-1.5 text-sm"><span className="flex-1 truncate">{draft.type === 'Expense' ? 'Debits only' : 'Credits only'}</span><RemoveBtn onClick={() => setDraft((d) => ({ ...d, type: 'All' }))} /></div>
                  </div>
                )}
                {!!draft.refunds?.length && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Refunds</span><button onClick={() => setDraft((d) => ({ ...d, refunds: [] }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    {REFUND_FILTERS.filter((f) => draft.refunds?.includes(f.key)).map((f) => (
                      <div key={f.key} className="flex items-center gap-2 py-1.5 text-sm"><span className="flex-1 truncate">{f.label}</span><RemoveBtn onClick={() => setDraft((d) => ({ ...d, refunds: (d.refunds ?? []).filter((k) => k !== f.key) }))} /></div>
                    ))}
                  </div>
                )}
                {draft.needsReview && (
                  <div>
                    <div className="flex items-center justify-between mb-1.5"><span className="text-[13px] font-semibold text-content-3">Review</span><button onClick={() => setDraft((d) => ({ ...d, needsReview: false }))} className="text-[13px] font-semibold text-primary">Clear</button></div>
                    <div className="flex items-center gap-2 py-1.5 text-sm"><span className="flex-1 truncate">To review only</span><RemoveBtn onClick={() => setDraft((d) => ({ ...d, needsReview: false }))} /></div>
                  </div>
                )}
              </div>
            )}
          </div>
  );
  const body = (
        <div className="flex flex-col md:flex-row md:min-h-[380px] min-h-0 flex-1 overflow-y-auto md:overflow-visible">
          {navTabs}{listPane}{selectedPane}
        </div>
  );
  const footer = (
        <div className="flex items-center justify-between md:px-5 md:py-3.5 md:border-t border-line">
          <button onClick={onClear} className="h-11 md:h-10 px-[18px] rounded-[10px] border border-line-strong bg-surface-2 text-content font-semibold text-sm">Clear</button>
          <div className="flex gap-2.5">
            <button onClick={onCancel} className="h-11 md:h-10 px-[18px] rounded-[10px] border border-line-strong bg-surface-2 text-content font-semibold text-sm">Cancel</button>
            <button onClick={onApply} className="h-11 md:h-10 px-5 rounded-[10px] bg-primary text-on-primary font-bold text-sm shadow-sm">Apply</button>
          </div>
        </div>
  );

  if (isMobile) {
    // Search, the count and the type picker stay pinned under the title while the list scrolls.
    const pinned = (
      <>
        {isSearchableSection(tab) && (
          <div className="flex items-center gap-2.5 px-5 border-b border-line focus-within:shadow-[inset_0_-2px_0_var(--primary)]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            <input value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search filters" placeholder={`Search ${tab.toLowerCase()}…`} className="no-focus-ring flex-1 h-12 bg-transparent outline-none text-sm text-content" />
          </div>
        )}
        <div className="px-5 py-3 flex items-center text-sm font-semibold text-content-2 border-b border-line">{count} filter{count === 1 ? '' : 's'} selected</div>
        {NAV.length > 1 && (
          <>
            <div className="px-5 py-3 border-b border-line">
              <button
                ref={triggerRef} type="button" aria-haspopup="listbox" aria-expanded={menuOpen} aria-label={`Filter by: ${tab}${filterSectionCount(tab as FilterSection, draft) ? `, ${filterSectionCount(tab as FilterSection, draft)} selected` : ''}`}
                onClick={() => setMenuOpen((o) => !o)}
                className={`flex items-center gap-2 w-full h-11 pl-3.5 pr-3 rounded-[11px] border bg-surface text-content text-[15px] font-semibold text-left ${FOCUS}`}
                style={{ borderColor: menuOpen ? 'var(--primary)' : 'var(--line-strong)' }}
              >
                <span className="text-content-3 text-[13px] font-semibold">Filter by</span>
                {tab}
                <CountBadge n={filterSectionCount(tab as FilterSection, draft)} />
                <svg className="ml-auto text-content-3" style={{ transform: menuOpen ? 'rotate(180deg)' : undefined, transition: 'transform 150ms' }} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
              </button>
            </div>
            {menuOpen && (
              <div
                ref={menuRef} role="listbox" aria-label="Filter type"
                className="absolute left-5 right-5 top-full -mt-1.5 z-20 bg-elevated border border-line-strong rounded-[12px] shadow-md p-1"
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                  e.preventDefault();
                  const opts = [...menuRef.current!.querySelectorAll<HTMLElement>('[role=option]')];
                  const i = opts.indexOf(document.activeElement as HTMLElement);
                  opts[(i + (e.key === 'ArrowDown' ? 1 : opts.length - 1)) % opts.length].focus();
                }}
              >
                {NAV.map((n) => (
                  <button
                    key={n} type="button" role="option" aria-selected={n === tab} onClick={() => chooseSection(n)}
                    className={`flex items-center gap-2.5 w-full h-11 px-3 rounded-[9px] text-[15px] text-left hover:bg-surface-2 ${FOCUS} ${n === tab ? 'text-primary font-semibold' : 'text-content'}`}
                  >
                    {n}
                    <CountBadge n={filterSectionCount(n, draft)} />
                    <span className="ml-auto w-[18px] text-primary">{n === tab && <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12l5 5L20 6" /></svg>}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </>
    );
    return (
      <BottomSheet isOpen onClose={onCancel} title="Filters" footer={footer} pinned={pinned}>
        <div className="-mx-5 -my-3 flex flex-col">{listPane}{selectedPane}</div>
      </BottomSheet>
    );
  }
  return (
    <Popover onClose={onCancel} label="Filters" className="absolute top-12 right-0 z-50 w-[820px] max-w-[calc(100vw-64px)] bg-elevated border border-line-strong rounded-[16px] shadow-md overflow-hidden flex flex-col">
      {header}{body}{footer}
    </Popover>
  );
}
