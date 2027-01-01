import { useEffect, useState } from 'react';
import { buttonClasses } from '../buttonClasses';
import { FileKindTile } from './FileThumbnail';
import { fetchReceiptPicture, releaseReceiptPicture, type ReceiptPicture as Loaded } from '../../lib/receiptPicture';
import type { ReceiptFile } from '../../lib/receipts';

/** One receipt picture. Pictures need the sign-in token, so the bytes are fetched and shown from an object URL. */
export function ReceiptPicture({ receiptId, file, size = 'preview', alt, className = '', offerOpen = false }: {
  receiptId: number; file: Pick<ReceiptFile, 'id' | 'missing'> | null; size?: 'preview' | 'original'; alt: string; className?: string; offerOpen?: boolean;
}) {
  const [pic, setPic] = useState<Loaded | null>(null);
  const fileId = file?.id ?? null;
  const known = file?.missing === true;
  useEffect(() => {
    if (fileId === null || known) { setPic(null); return; }
    let live = true;
    let mine: Loaded | null = null;
    setPic(null);
    fetchReceiptPicture(receiptId, fileId, size).then((p) => {
      if (!live) { releaseReceiptPicture(p); return; }
      mine = p;
      setPic(p);
    }).catch(() => { if (live) setPic({ ok: false, missing: false }); });
    return () => { live = false; releaseReceiptPicture(mine); };
  }, [receiptId, fileId, size, known]);

  if (known || (pic && !pic.ok)) {
    return (
      <div className={`flex items-center justify-center text-center text-[12px] text-content-3 px-2 ${className}`} role="img" aria-label={alt}>
        {known || (pic && !pic.ok && pic.missing) ? 'Picture missing' : 'Picture unavailable'}
      </div>
    );
  }
  if (!pic) return <div className={`animate-pulse bg-surface-2 ${className}`} role="img" aria-label={`${alt} (loading)`} />;
  // A PDF has no preview picture, so the server sends the PDF itself; an <img> would draw it broken.
  if (!pic.type.startsWith('image/')) {
    const kind = pic.type === 'application/pdf' ? 'PDF' : 'File';
    return (
      <div className={`flex flex-col items-center justify-center gap-3 ${className}`}>
        <FileKindTile kind={kind} label={alt || undefined} className="h-14 w-10 rounded-sm" />
        {offerOpen && (
          <a href={pic.url} target="_blank" rel="noopener" className={buttonClasses({ variant: 'outline', size: 'row' })}>Open {kind}</a>
        )}
      </div>
    );
  }
  return <img src={pic.url} alt={alt} className={`object-contain ${className}`} />;
}

/** The picture on a dark mat, with a page strip when the receipt has several photos. */
export default function ReceiptViewer({ receiptId, files, title }: { receiptId: number; files: ReceiptFile[]; title: string }) {
  const [page, setPage] = useState(0);
  const current = files[Math.min(page, Math.max(files.length - 1, 0))] ?? null;
  return (
    <div>
      <div className="rounded-[18px] bg-surface-2 border border-line flex items-center justify-center p-4 min-h-[260px] max-h-[520px] overflow-hidden">
        <ReceiptPicture receiptId={receiptId} file={current} alt={`${title}, page ${page + 1} of ${files.length}`} className="max-h-[480px] w-full rounded-[6px]" offerOpen />
      </div>
      {files.length > 1 && (
        <div className="flex gap-2 mt-3 flex-wrap" role="group" aria-label="Pages">
          {files.map((f, i) => (
            <button key={f.id} type="button" onClick={() => setPage(i)} aria-pressed={i === page} aria-label={`Page ${i + 1}`}
              className={`w-12 h-14 rounded-[8px] overflow-hidden bg-surface-2 border-2 ${i === page ? 'border-primary' : 'border-line'}`}>
              <ReceiptPicture receiptId={receiptId} file={f} alt="" className="w-full h-full" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The small picture beside an inbox row; the first page. */
export function ReceiptThumb({ receiptId, fileId, size = 44 }: { receiptId: number; fileId: number | null; size?: number }) {
  return (
    <span className="shrink-0 rounded-[8px] bg-surface-2 border border-line overflow-hidden flex items-center justify-center" style={{ width: size, height: size + 8 }}>
      <ReceiptPicture receiptId={receiptId} file={fileId === null ? null : { id: fileId, missing: false }} alt="" className="w-full h-full" />
    </span>
  );
}
