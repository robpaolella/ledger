import { SegmentedControl } from '../primitives';

export type Mode = 'one' | 'long';
export function ModeSwitch({ mode, change }: { mode: Mode; change: (m: Mode) => void }) {
  return <SegmentedControl<Mode> className="[&_button]:min-h-11 justify-self-center" value={mode} onChange={change} options={[{ value: 'one', label: 'One photo' }, { value: 'long', label: 'Long receipt' }]} />;
}
export const rule = (mode: Mode) => mode === 'long' ? 'Store name to TOTAL. Repeat 2 lines.' : 'Longer than your phone? Switch to Long receipt.';

export function FrameDrawing() {
  return <svg viewBox="0 0 280 112" role="img" aria-label="A receipt lying flat with all four edges inside the frame" className="w-full h-28 rounded-md bg-black/80 text-black">
    <rect x="96" y="7" width="88" height="98" rx="6" fill="none" stroke="var(--primary)" strokeWidth="2" />
    <path d="M105 14h70v84l-7-3-7 3-7-3-7 3-7-3-7 3-7-3-7 3-7-3-7 3z" fill="white" stroke="var(--line-strong)" />
    <g stroke="currentColor" strokeWidth="2"><path d="M123 25h34 M115 38h48 M115 47h31m8 0h9 M115 56h28m11 0h9 M115 65h35m4 0h9 M115 78h48" /></g>
  </svg>;
}

export function OptionIcon({ kind }: { kind: 'camera' | 'photos' | 'file' | 'download' }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round">
    {kind === 'download' ? <path d="M12 3v12m-5-5 5 5 5-5 M3 15v5h18v-5"/> : kind === 'camera' ? <><path d="M3 7h4l2-3h6l2 3h4v13H3z"/><circle cx="12" cy="13" r="4"/></> : kind === 'photos' ? <><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.3"/><path d="m4 18 5-5 3 3 4-6 5 7"/></> : <><path d="M5 2h9l5 5v15H5z M14 2v6h5 M8 12h8 M8 16h7"/></>}
  </svg>;
}
