/**
 * Receipt pictures are served only to signed-in people, so an <img src> cannot reach them (it
 * sends no Authorization header). Fetch the bytes with the token and show an object URL instead.
 */

export type ReceiptPicture =
  | { ok: true; url: string; type: string }
  | { ok: false; missing: boolean };

/** Load one picture. `missing` is true when the server answered "Picture missing" (file gone after a restore). */
export async function fetchReceiptPicture(
  receiptId: number, fileId: number, size: 'preview' | 'original' = 'preview',
): Promise<ReceiptPicture> {
  const token = localStorage.getItem('token');
  const res = await fetch(`/api/receipts/${receiptId}/files/${fileId}?size=${size}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) return { ok: false, missing: res.status === 404 };
  const blob = await res.blob();
  return { ok: true, url: URL.createObjectURL(blob), type: blob.type };
}

/** Release an object URL made by fetchReceiptPicture once its picture is off screen. */
export function releaseReceiptPicture(picture: ReceiptPicture | null): void {
  if (picture?.ok) URL.revokeObjectURL(picture.url);
}
