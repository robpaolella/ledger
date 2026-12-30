import { useEffect, useRef, useState } from 'react';
import { useDialogLayer } from '../../hooks/useDialogLayer';
import { ModeSwitch, rule, type Mode } from './GuideParts';
import { canvas, context, framedRegion, shoot, type Shot } from './photos';
import { liveHint, luminance } from './photoQuality';

interface Props {
  mode: Mode; changeMode: (mode: Mode) => void; shots: Shot[]; retake: number | null;
  unavailable: (denied: boolean) => void; onPhoto: (file: File) => void;
  onClose: () => void; review: () => void;
}

export default function LiveCamera({ mode, changeMode, shots, retake, unavailable, onPhoto, onClose, review }: Props) {
  const root = useRef<HTMLDivElement>(null), video = useRef<HTMLVideoElement>(null), frame = useRef<HTMLDivElement>(null);
  const active = useRef(false), locked = useRef(false);
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false);
  const [hint, setHint] = useState(''), [error, setError] = useState('');
  const [torch, setTorch] = useState<boolean | null>(null);
  useDialogLayer(root, true, onClose);
  useEffect(() => {
    let closed = false, running = false, generation = 0;
    let stream: MediaStream | undefined, interval: number | undefined;
    const el = video.current!;
    active.current = true;
    const lost = () => { if (!closed && !document.hidden) unavailable(false); };
    function stop() {
      generation++; running = false;
      window.clearInterval(interval);
      stream?.getVideoTracks().forEach(t => t.removeEventListener('ended', lost));
      stream?.getTracks().forEach(t => t.stop()); stream = undefined; el.srcObject = null;
      if (!closed) { setReady(false); setTorch(null); setHint(''); }
    }
    async function open() {
      if (closed || running || document.hidden) return;
      running = true;
      const session = ++generation;
      try {
        const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
        // A permission prompt can finish after a lock, another resume, or Cancel.
        if (session !== generation) { next.getTracks().forEach(t => t.stop()); return; }
        stream = next;
        const track = next.getVideoTracks()[0];
        if (!track) { lost(); return; }
        track.addEventListener('ended', lost);
        el.srcObject = next;
        await el.play();
        if (session !== generation) return;
        setReady(true); setError('');
        if ((track.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined)?.torch) setTorch(false);
        const sample = canvas(320, 1), ctx = context(sample);
        let previous: Uint8Array | undefined;
        interval = window.setInterval(() => {
          if (!frame.current || !el.videoWidth || el.readyState < 2 || !el.clientHeight) return;
          const region = framedRegion(el, frame.current);
          const h = Math.max(1, Math.min(640, Math.round(320 * region[3] / region[2])));
          if (sample.height !== h) sample.height = h;
          ctx.drawImage(el, ...region, 0, 0, 320, h);
          const pixels = luminance(ctx.getImageData(0, 0, 320, h).data);
          setHint(liveHint(pixels, previous)); previous = pixels;
        }, 300);
      } catch (e) { if (session === generation) unavailable(e instanceof DOMException && e.name === 'NotAllowedError'); }
    }
    const visibility = () => { if (document.hidden) stop(); else void open(); };
    void open();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', stop); window.addEventListener('pageshow', open);
    return () => {
      closed = true; active.current = false; stop();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', stop); window.removeEventListener('pageshow', open);
    };
  }, [unavailable]);

  const index = retake ?? shots.length, long = mode === 'long', previous = long ? shots[index - 1] : undefined;
  async function shutter() {
    if (locked.current || !ready || !video.current || !frame.current) return;
    locked.current = true; setBusy(true);
    try {
      const file = await shoot(video.current, frame.current, index + 1);
      if (active.current) onPhoto(file);
    } catch { if (active.current) setError('The photo could not be captured. Try again or use the camera app.'); }
    finally { locked.current = false; if (active.current) setBusy(false); }
  }
  async function light() {
    const track = (video.current?.srcObject as MediaStream | null)?.getVideoTracks()[0];
    if (!track || torch === null) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torch } as MediaTrackConstraintSet] });
      if (active.current) setTorch(!torch);
    } catch { if (active.current) { setTorch(null); setError('The camera light is not available.'); } }
  }
  const canReview = long && shots.length > 0 && retake === null;
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Receipt camera" className="dark fixed inset-0 z-[100] flex h-dvh flex-col overflow-y-auto bg-black text-white text-sm" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
    <header className="grid grid-cols-[1fr_auto_1fr] items-center px-3 py-1">
      <button className="min-h-11 justify-self-start px-2" onClick={onClose}>Cancel</button>
      <strong>{retake !== null ? `Retake section ${index + 1}` : long ? `Long receipt · section ${index + 1}` : 'Receipt'}</strong>
      {torch !== null && <button className="min-h-11 justify-self-end px-2" aria-pressed={torch} onClick={light}>Light</button>}
    </header>
    <div className="relative min-h-52 flex-1 overflow-hidden">
      <video ref={video} muted playsInline className="absolute inset-0 size-full object-cover" />
      <div ref={frame} className="absolute inset-x-5 inset-y-14 rounded-[14px] border-2 border-white overflow-hidden" style={{ boxShadow: '0 0 0 100vmax rgb(0 0 0 / 55%)' }}>
        {previous?.overlap && <div className="relative bg-primary/30 border-b-2 border-dashed border-primary"><img src={previous.overlap} alt="Bottom lines of the preceding section" className="w-full opacity-50"/><span className="absolute right-0 top-0 bg-black/75 px-2 text-xs">Overlap</span></div>}
      </div>
      <div className="absolute inset-x-3 top-3 text-center"><span className="inline-block rounded-full bg-black/80 px-3 py-1.5 font-semibold">{long ? index ? 'Move down. Line up the blue lines' : 'Start at the top: the store name' : 'Flat, good light, fill the frame'}</span></div>
      <div aria-live="polite" className="absolute inset-x-2 bottom-2 text-center"><span className="inline-block rounded-full bg-black/80 px-3 py-1.5">{error || (!ready ? 'Opening camera…' : hint || (long ? 'Finish when TOTAL and the card line are in' : 'Hold steady, then tap the shutter'))}</span></div>
    </div>
    <footer className="shrink-0 px-4 pb-3 text-center">
      {!shots.length && <ModeSwitch mode={mode} change={changeMode} />}
      <p className="my-2 text-sm">{rule(mode)}</p>
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
        <span className="flex items-center gap-2 text-xs">{shots.length > 0 && <>{shots[shots.length - 1].preview && <img alt="Last section" className="h-11 w-8 rounded-sm object-cover" src={shots[shots.length - 1].preview!}/>} {shots.length} taken</>}</span>
        <button disabled={!ready || busy} onClick={shutter} aria-label="Take photo" className="size-16 rounded-full border-4 border-white p-1 disabled:opacity-50"><span className="block size-full rounded-full bg-white"/></button>
        {canReview && <button className="min-h-11 justify-self-end px-2 font-bold" onClick={review}>Review</button>}
      </div>
      {(!ready || error) && <button className="min-h-11 underline" onClick={() => unavailable(false)}>Use the camera app instead</button>}
    </footer>
  </div>;
}
