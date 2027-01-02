import { useCallback, useEffect, useRef, useState } from 'react';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import Button from '../Button';
import InlineNotification from '../InlineNotification';
import ResponsiveModal from '../ResponsiveModal';
import LiveCamera from './LiveCamera';
import CheckPhoto from './CheckPhoto';
import ConfirmDeleteButton from '../ConfirmDeleteButton';
import SavingReceipts from './SavingReceipts';
import SectionReview from './SectionReview';
import FileReview from './FileReview';
import { FrameDrawing, ModeSwitch, OptionIcon, rule, type Mode } from './GuideParts';
import type { Shot } from './photos';
import { ACCEPT, MAX_FILE_BYTES, MAX_PAGES, saveReceipts, type UploadResult, type RowProgress } from './uploads';

type Screen = 'menu' | 'live' | 'coach' | 'denied' | 'check' | 'review' | 'files' | 'saving' | 'result' | 'pause' | 'switch';
interface CaptureProps { onClose: () => void; onSaved: (receiptIds: number[]) => void }

export default function ReceiptCapture(props: CaptureProps) {
  const { hasPermission } = useAuth();
  return hasPermission('transactions.edit') ? <Capture {...props} /> : null;
}

function Capture({ onClose, onSaved }: CaptureProps) {
  const mobile = useIsMobile(), { addToast } = useToast();
  const [screen, setScreen] = useState<Screen>('menu'), [mode, setMode] = useState<Mode>('one');
  const [shots, setShots] = useState<Shot[]>([]), [retake, setRetake] = useState<number | null>(null);
  const [native, setNative] = useState(false), [photo, setPhoto] = useState<File | null>(null);
  const [fileGroups, setFileGroups] = useState<File[][]>([]), [issue, setIssue] = useState('');
  const [result, setResult] = useState<UploadResult>({ ids: [], issues: [] });
  const [progress, setProgress] = useState<RowProgress[]>([]);
  const [dragging, setDragging] = useState(false);
  const [returnTo, setReturnTo] = useState<Screen>('menu');
  const sending = useRef(false), fileInput = useRef<HTMLInputElement>(null), photosInput = useRef<HTMLInputElement>(null), cameraInput = useRef<HTMLInputElement>(null);
  const long = mode === 'long', index = retake ?? shots.length, previous = shots[index - 1];
  const unavailable = useCallback((denied: boolean) => { setNative(true); setScreen(denied ? 'denied' : 'coach'); }, []);
  useEffect(() => {
    if (mobile || screen !== 'menu') return;
    // A missed drop must not navigate away from the signed-in Ledger tab.
    const keepPage = (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
    window.addEventListener('dragover', keepPage); window.addEventListener('drop', keepPage);
    return () => { window.removeEventListener('dragover', keepPage); window.removeEventListener('drop', keepPage); };
  }, [mobile, screen]);
  function camera() {
    setIssue('');
    if (!native && window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function') setScreen('live');
    else unavailable(false);
  }
  function changeMode(next: Mode) {
    if (next === mode) return;
    if (shots.length) setScreen('switch');
    else setMode(next);
  }
  function startOnePhoto() {
    setShots([]); setRetake(null); setPhoto(null); setMode('one'); camera();
  }
  function leaveCamera() {
    if (shots.length) { setRetake(null); setScreen('review'); } else onClose();
  }
  function check(file: File) {
    if (file.size > MAX_FILE_BYTES) { setIssue('This photo exceeds 15 MB. Choose a smaller photo.'); setNative(true); setScreen('coach'); return; }
    setPhoto(file); setIssue(''); setScreen('check');
  }
  function choose(picked: File[]) {
    if (!picked.length) return;
    if (picked.length > 20) { setIssue('Choose up to 20 files at a time.'); return; }
    const tooBig = picked.find(f => f.size > MAX_FILE_BYTES);
    if (tooBig) { setIssue(`${tooBig.name} exceeds 15 MB. Choose a smaller file.`); return; }
    setIssue(''); setFileGroups(picked.map(f => [f])); setScreen('files');
  }
  async function save(groups: File[][]) {
    if (sending.current) return;
    sending.current = true;
    setFileGroups(groups); setReturnTo(screen);
    setProgress(groups.map(() => ({ state: 'waiting', percent: 0 }))); setScreen('saving');
    try {
      const outcome = await saveReceipts(groups, (index, row) => setProgress(current => current.map((item, i) => i === index ? row : item)));
      if (outcome.issues.length) { setResult(outcome); setScreen('result'); return; }
      const n = outcome.ids.length;
      addToast(n === 1 ? '1 receipt added. Reading it now.' : `${n} receipts added. Reading them now.`);
      onSaved(outcome.ids);
    } finally { sending.current = false; }
  }
  function use(shot: Shot) {
    if (!long) { void save([[shot.file]]); return; }
    const next = [...shots]; next[index] = shot; setShots(next); setPhoto(null);
    if (retake !== null || next.length === MAX_PAGES) { setRetake(null); setScreen('review'); } else camera();
  }
  const option = (kind: 'camera' | 'photos' | 'file', label: string, help: string, click: () => void) => <button type="button" onClick={click} className="w-full flex items-center gap-3 rounded-control border border-line bg-surface px-3 py-3 text-left hover:bg-surface-2">
    <span className="flex size-11 shrink-0 items-center justify-center rounded-md bg-surface-2 text-primary"><OptionIcon kind={kind}/></span><span className="text-sm font-bold text-content">{label}<small className="mt-0.5 block font-normal text-content-2">{help}</small></span>
  </button>;
  const notice = issue && <InlineNotification type="warning" className="mt-3" message={issue}/>;
  return <>
    <input ref={fileInput} type="file" aria-label="Receipt files" hidden multiple accept={ACCEPT} onChange={e => { choose(Array.from(e.target.files || [])); e.target.value = ''; }} />
    <input ref={photosInput} type="file" aria-label="Receipt photos" hidden multiple={screen === 'menu'} accept="image/*,.heic,.heif" onChange={e => { const picked = Array.from(e.target.files || []); if (screen === 'menu') choose(picked); else if (picked[0]) check(picked[0]); e.target.value = ''; }} />
    <input ref={cameraInput} type="file" aria-label="Native receipt camera" hidden capture="environment" accept="image/*" onChange={e => { const file = e.target.files?.[0]; if (file) check(file); e.target.value = ''; }} />
    {screen === 'menu' && <ResponsiveModal isOpen title="Add a receipt" description={mobile ? 'Right after you buy is best. When your bank posts the charge, Ledger shows the charges that fit and you pick one.' : 'Drop files here, or choose them. Several at once is fine.'} onClose={onClose}>
      {mobile ? <div className="grid gap-2">
        {option('camera', 'Take photo', 'Ledger shows you how. Long receipts go in sections.', camera)}
        {option('photos', 'Choose from Photos', 'Pick one or many', () => photosInput.current?.click())}
        {option('file', 'Choose files', 'PDF, screenshot, JPEG, PNG, WebP, HEIC', () => fileInput.current?.click())}
      </div> : <><div onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }} onDrop={e => { e.preventDefault(); setDragging(false); choose(Array.from(e.dataTransfer.files)); }} className={`flex flex-col items-center gap-2 rounded-card border-[1.5px] border-dashed px-5 py-7 text-center transition-colors ${dragging ? 'border-primary bg-surface-2' : 'border-line-strong bg-surface-2 hover:border-primary'}`}>
        <span className="text-primary"><OptionIcon kind="download"/></span><strong>Drag receipts here</strong><p className="text-sm text-content-2">JPEG, PNG, WebP, HEIC or PDF · up to 20 files at a time</p>
        <Button className="mt-2" onClick={() => fileInput.current?.click()}>Choose files</Button>
      </div><div className="mt-3 flex items-start gap-2 rounded-md border border-line bg-surface-2 p-3 text-sm text-content-2"><span className="shrink-0"><OptionIcon kind="camera"/></span><p>On your phone, Add receipt also offers the camera and Photos.</p></div></>}{notice}
    </ResponsiveModal>}
    {screen === 'live' && <LiveCamera mode={mode} changeMode={changeMode} shots={shots} retake={retake} unavailable={unavailable} onPhoto={check} onClose={leaveCamera} review={() => setScreen('review')}/>}
    {screen === 'denied' && <ResponsiveModal isOpen title="Camera is off for Ledger" description="This browser blocked Ledger from the camera, so the live guide can’t start." onClose={leaveCamera} footer={<div className="grid gap-2"><Button onClick={() => setScreen('coach')}>Use the camera app instead</Button><Button variant="outline" onClick={() => photosInput.current?.click()}>Choose from Photos</Button></div>}>
      <div className="space-y-2 rounded-md border border-line bg-surface-2 p-3 text-sm text-content-2"><strong className="text-content">To turn it on</strong><p>iPhone Safari: tap <b>aA</b> in the address bar, then Website Settings, Camera, Allow.</p><p>Android Chrome: tap the icon left of the address, then Permissions, Camera, Allow.</p></div>{notice}
    </ResponsiveModal>}
    {screen === 'coach' && <ResponsiveModal isOpen onClose={leaveCamera} title={long && index > 0 ? `Section ${index + 1}` : 'Take a readable photo'} description={previous ? 'Start this photo with these lines at the top:' : window.isSecureContext ? 'Your phone’s camera opens next. Use the tips below before taking the photo.' : 'Your phone’s camera opens next. Ledger’s live guide needs a secure (https) address.'} footer={<div className="grid gap-2">
      <Button onClick={() => cameraInput.current?.click()}>Open camera</Button>
      {shots.length > 0 && retake === null && <Button variant="outline" onClick={() => setScreen('review')}>Review {shots.length} {shots.length === 1 ? 'section' : 'sections'}</Button>}
      <Button variant="outline" onClick={() => photosInput.current?.click()}>Choose from Photos</Button>
    </div>}>
      <div className="grid gap-3 text-sm text-content-2">{previous ? <>{previous.overlap ? <img src={previous.overlap} alt={`Bottom lines of section ${index}`} className="w-full rounded-sm border border-primary"/> : <p>Repeat the last two lines of section {index}.</p>}<p>Keep going until a photo includes TOTAL and the card line.</p></> : <><FrameDrawing/><ol className="list-decimal space-y-1 pl-5"><li>Lay it flat on a dark surface.</li><li>Fill the screen; keep all four edges in.</li><li>Good light, no shadow or shine.</li></ol></>}
        <ModeSwitch mode={mode} change={changeMode}/><p>{rule(mode)}</p>{long && !index && <p>Start at the top: the store name.</p>}
      </div>{notice}</ResponsiveModal>}
    {screen === 'check' && photo && <CheckPhoto file={photo} section={long ? index + 1 : undefined} use={use} retake={camera}/>}
    {screen === 'review' && <SectionReview shots={shots} change={setShots} close={() => shots.length ? setScreen('pause') : onClose()} more={() => { setRetake(null); camera(); }} retake={i => { setRetake(i); camera(); }} done={() => save([shots.map(s => s.file)])}/>}
    {screen === 'switch' && <ResponsiveModal isOpen title="Switch to One photo?" description="Switching modes discards the sections in this receipt." onClose={camera} footer={<div className="grid gap-2">
      <Button onClick={camera}>Keep sections</Button>
      <ConfirmDeleteButton variant="block" label="Discard and switch" confirmLabel="Confirm discard?" onConfirm={startOnePhoto}/>
    </div>}><p className="text-sm text-content-2">{shots.length} {shots.length === 1 ? 'section' : 'sections'} in this receipt.</p></ResponsiveModal>}
    {screen === 'pause' && <ResponsiveModal isOpen title="Receipt not saved" description="Your photos are still here. Continue reviewing or discard this receipt." onClose={() => setScreen('review')} footer={<div className="grid gap-2">
      <Button onClick={() => setScreen('review')}>Continue review</Button>
      <ConfirmDeleteButton variant="block" label="Discard photos" confirmLabel="Confirm discard?" onConfirm={onClose}/>
    </div>}><p className="text-sm text-content-2">{shots.length} {shots.length === 1 ? 'section' : 'sections'} in this receipt.</p></ResponsiveModal>}
    {screen === 'files' && <FileReview initial={fileGroups} close={() => { setIssue(''); setScreen('menu'); }} save={save}/>}
    {screen === 'saving' && <SavingReceipts groups={fileGroups} progress={progress}/>}
    {screen === 'result' && <ResponsiveModal isOpen title={result.uncertain ? 'Check the upload' : result.ids.length ? 'Some files were not added' : 'No receipt added'} onClose={() => result.ids.length ? onSaved(result.ids) : setScreen(returnTo)} footer={<Button onClick={() => result.ids.length ? onSaved(result.ids) : setScreen(returnTo)}>{result.ids.length ? 'Done' : 'Back to review'}</Button>}>
      {result.ids.length > 0 && <p className="mb-3">Saved {result.ids.length} {result.ids.length === 1 ? 'receipt' : 'receipts'}. Check the saved pages before adding more.</p>}
      <ul className="grid gap-2">{result.issues.map((message, i) => <li key={i}><InlineNotification type="warning" message={message}/></li>)}</ul>
    </ResponsiveModal>}
  </>;
}
