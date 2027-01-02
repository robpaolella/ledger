import { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { RECEIPTS_CHANGED, type ReceiptSummary } from '../lib/receipts';

/** Which transactions have a receipt attached: transaction id → receipt id. */
export function useReceiptLinks(): Map<number, number> {
  const [links, setLinks] = useState<Map<number, number>>(() => new Map());
  useEffect(() => {
    const load = () => apiFetch<{ data: ReceiptSummary[] }>('/receipts?matched=1')
      .then((r) => setLinks(new Map(r.data.filter((x) => x.transactionId !== null).map((x) => [x.transactionId!, x.id]))))
      .catch(() => {});
    load();
    window.addEventListener(RECEIPTS_CHANGED, load);
    return () => window.removeEventListener(RECEIPTS_CHANGED, load);
  }, []);
  return links;
}
