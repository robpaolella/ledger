import { useEffect, useState } from 'react';
import Spinner from '../Spinner';
import { apiFetch } from '../../lib/api';
import { Card, CardHeader, LoadError, PanelHeader } from './ui';

interface Reader { builtIn: boolean; visionModel: string | null; visionReady: boolean; pending: number }

/** Settings > Receipts: how Ledger reads and places receipts. Nothing here changes what Ledger does by itself. */
export default function ReceiptsPanel() {
  const [reader, setReader] = useState<Reader | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => { setFailed(false); apiFetch<{ data: Reader }>('/receipts/reader').then((r) => setReader(r.data)).catch(() => setFailed(true)); };
  useEffect(load, []);

  const model = reader?.visionModel ? (reader.visionReady ? `${reader.visionModel} (ready)` : `${reader.visionModel} (not reachable right now)`) : 'Not set up';
  const rows: [string, string][] = reader ? [
    ['Built-in reader', 'On. Reads store, date, total, card digits and items from each photo, with nothing leaving this computer.'],
    ['Local AI model', reader.visionModel ? `${model}. It helps the built-in reader with items and hard photos.` : 'Not set up. The built-in reader works without one.'],
    ['Waiting to be read', reader.pending === 0 ? 'Nothing' : `${reader.pending} ${reader.pending === 1 ? 'receipt' : 'receipts'}`],
  ] : [];

  return (
    <div className="flex flex-col gap-[22px]">
      <PanelHeader title="Receipts" description="How Ledger reads receipts and finds the bank charge each one belongs to." />
      {failed ? <LoadError onRetry={load} /> : !reader ? <Spinner /> : (
        <>
          <Card>
            <CardHeader title="Reading" divider />
            <dl className="m-0 px-4 md:px-6 py-2">
              {rows.map(([k, v]) => (
                <div key={k} className="flex flex-col md:flex-row md:items-baseline gap-1 md:gap-4 py-3 border-b border-line last:border-b-0 text-sm">
                  <dt className="md:w-44 shrink-0 text-[13px] font-semibold text-content">{k}</dt>
                  <dd className="m-0 text-content-2 leading-snug">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <Card>
            <CardHeader title="Matching" divider />
            <ul className="m-0 px-4 md:px-6 py-4 pl-8 md:pl-10 text-sm text-content-2 leading-relaxed flex flex-col gap-1.5">
              <li>Nothing attaches by itself. Ledger shows the charges that fit and you pick one.</li>
              <li>Ledger looks at charges from one day before to five days after the purchase date.</li>
              <li>After 14 days with no charge a receipt moves to Needs you. Ledger keeps looking for 60 days.</li>
              <li>Unmatching a receipt puts it back in the inbox and leaves the charge as you had it.</li>
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
