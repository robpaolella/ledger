import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import { useToast } from '../../context/ToastContext';
import { useAuth } from '../../context/AuthContext';
import { Switch } from '../primitives';
import Spinner from '../Spinner';
import { Card } from './ui';

/** Settings > Household > Rules: whether Ledger pairs a credit with the purchase it refunds when it is certain. */
export default function RefundPairingCard() {
  const { addToast } = useToast();
  const { isAdmin } = useAuth();
  const [on, setOn] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try { setOn((await apiFetch<{ data: { autoPair: boolean } }>('/refunds/settings')).data.autoPair); }
    catch { setFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const toggle = async (next: boolean) => {
    setOn(next);
    try {
      await apiFetch('/refunds/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoPair: next }) });
      addToast(next ? 'Sure refunds will pair by themselves' : 'Every refund will ask you first');
    } catch {
      setOn(!next);
      addToast('Couldn’t save that change. Try again.', 'error');
    }
  };

  return (
    <Card>
      <div className="flex items-center justify-between gap-4 px-4 md:px-6 py-4">
        <div className="min-w-0">
          <div className="text-[14.5px] font-semibold text-content">Pair sure refunds by itself</div>
          <div className="text-[12.5px] text-content-3 mt-0.5 leading-snug">
            When a credit matches exactly one charge from the same seller on the same account, or an Amazon order, Ledger pairs them and copies the purchase’s category. Turn this off and those credits ask you first, like every other possible refund.
            {!isAdmin() && ' Only an owner or administrator can change this.'}
            {failed && ' Couldn’t load the setting.'}
          </div>
        </div>
        {on === null && !failed ? <Spinner /> : <Switch checked={!!on} onChange={toggle} disabled={failed || !isAdmin()} title="Pair sure refunds by itself" />}
      </div>
    </Card>
  );
}
