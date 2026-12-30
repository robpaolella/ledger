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
  const style = 'h-14 w-10 shrink-0 rounded-sm bg-surface-2';
  return url
    ? <img src={url} alt="" loading="lazy" decoding="async" onError={() => setUrl(null)} className={`${style} object-contain`} />
    : <span aria-hidden="true" className={`${style} grid place-items-center text-xs font-bold text-content-2`}>{kind.slice(0, 4)}</span>;
}
