import { useEffect, useState } from 'react';

export default function FileThumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  const kind = (file.name.split('.').pop() || 'file').toUpperCase();
  useEffect(() => {
    if (!/^(JPE?G|PNG|WEBP|HEIC|HEIF)$/i.test(kind)) { setUrl(null); return; }
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file, kind]);
  const style = 'h-14 w-10 shrink-0 rounded-sm';
  return url
    ? <img src={url} alt="" loading="lazy" decoding="async" onError={() => setUrl(null)} className={`${style} bg-surface-2 object-contain`} />
    : <FileKindTile kind={kind} className={style} />;
}

export function FileKindTile({ kind, label, className = '' }: { kind: string; label?: string; className?: string }) {
  const named = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true };
  return <span {...named} className={`grid place-items-center bg-surface-2 text-xs font-bold text-content-2 ${className}`}>{kind.slice(0, 4)}</span>;
}
