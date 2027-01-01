import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { apiFetch } from '../lib/api';
import { RECEIPTS_CHANGED, type ReceiptSummary } from '../lib/receipts';

/** Count of receipts waiting on a person, for the nav badge. Refetches on navigation and on `receipts-changed`. */
export function useReceiptsNeedingYou(): number {
  const [count, setCount] = useState(0);
  const { pathname } = useLocation();
  useEffect(() => {
    const refetch = () => apiFetch<{ data: ReceiptSummary[] }>('/receipts?stage=needs')
      .then((r) => setCount(r.data.length)).catch(() => {});
    refetch();
    window.addEventListener(RECEIPTS_CHANGED, refetch);
    return () => window.removeEventListener(RECEIPTS_CHANGED, refetch);
  }, [pathname]);
  return count;
}
