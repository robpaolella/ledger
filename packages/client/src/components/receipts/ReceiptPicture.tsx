import { useEffect, useState } from 'react';
import Button from '../Button';
import { FileKindTile } from './FileThumbnail';
import { fetchReceiptPicture, releaseReceiptPicture, type ReceiptPicture as Loaded } from '../../lib/receiptPicture';
import { countFiles, type ReceiptFile } from '../../lib/receipts';

// The kinds the server stores (CONTENT_TYPE in receiptFiles.ts). Anything else is drawn as unavailable.
const PICTURE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * Uploaded bytes are only ever saved as a file, never opened in a tab: a blob URL would show them on
 * Ledger's own origin without the sandbox and nosniff headers the file route sends. The link exists
 * only for the click, so it cannot be opened in a new tab either.
 */
function saveFile(url: string, name: string) {
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

/**
 * One receipt picture. Pictures need the sign-in token, so the bytes are fetched and shown from an object URL.
 * With `downloadName`, a PDF offers Download PDF, saved under that name.
 */
export function ReceiptPicture({ receiptId, file, size = 'preview', alt, className = '', downloadName }: {
  receiptId: number; file: Pick<ReceiptFile, 'id' | 'missing'> | null; size?: 'preview' | 'original'; alt: string; className?: string; downloadName?: string;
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

  const unknownType = pic?.ok && pic.type !== 'application/pdf' && !PICTURE_TYPES.includes(pic.type);
  if (known || (pic && !pic.ok) || unknownType) {
    return (
      <div className={`flex items-center justify-center text-center text-[12px] text-content-3 px-2 ${className}`} role="img" aria-label={alt}>
        {known || (pic && !pic.ok && pic.missing) ? 'Picture missing' : 'Picture unavailable'}
      </div>
    );
  }
  if (!pic) return <div className={`animate-pulse bg-surface-2 ${className}`} role="img" aria-label={`${alt} (loading)`} />;
  // A PDF has no preview picture, so the server sends the PDF itself; an <img> would draw it broken.
  if (pic.type === 'application/pdf') {
    return (
      <div className={`flex flex-col items-center justify-center gap-3 ${className}`}>
        {/* On the receipt page the tile sits on a mat of its own colour, so only there it takes an outline. */}
        <FileKindTile kind="PDF" label={alt || undefined} className={`h-14 w-10 rounded-sm ${downloadName ? 'border border-line-strong' : ''}`} />
        {downloadName && <Button variant="outline" size="row" onClick={() => saveFile(pic.url, downloadName)}>Download PDF</Button>}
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
        <ReceiptPicture receiptId={receiptId} file={current} alt={`${title}, page ${page + 1} of ${files.length}`} className="max-h-[480px] w-full rounded-[6px]" downloadName={`receipt-${receiptId}-page-${page + 1}.pdf`} />
      </div>
      {files.length > 1 && (
        <div className="flex items-center gap-3 mt-3 flex-wrap">
          <div className="flex gap-2 flex-wrap" role="group" aria-label="Pages">
            {files.map((f, i) => (
              <button key={f.id} type="button" onClick={() => setPage(i)} aria-pressed={i === page} aria-label={`Page ${i + 1}`}
                className={`w-12 h-14 rounded-[8px] overflow-hidden bg-surface-2 border-2 ${i === page ? 'border-primary' : 'border-line'}`}>
                <ReceiptPicture receiptId={receiptId} file={f} alt="" className="w-full h-full" />
              </button>
            ))}
          </div>
          <span className="text-[13px] text-content-3">{countFiles(files)}, one receipt</span>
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
