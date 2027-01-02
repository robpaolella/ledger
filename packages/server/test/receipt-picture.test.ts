import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchReceiptPicture, releaseReceiptPicture } from '../../client/src/lib/receiptPicture';

// Intent (LEDG-41, receipt-storage): the client fetches receipt pictures with its token, because the
// picture routes need sign-in and an <img src> sends no token.
afterEach(() => { vi.unstubAllGlobals(); });

function stub(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'token' ? 'abc.def' : null) });
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:picture-1', revokeObjectURL: vi.fn() }));
  return fetchMock;
}

describe('fetchReceiptPicture', () => {
  // The type lets the screen draw a PDF, which has no preview picture, as a PDF tile instead of a broken image.
  it('asks the signed-in picture route with the bearer token and returns a viewable URL and its type', async () => {
    const fetchMock = stub(new Response(new Blob(['x'], { type: 'image/jpeg' }), { status: 200 }));
    expect(await fetchReceiptPicture(12, 34)).toEqual({ ok: true, url: 'blob:picture-1', type: 'image/jpeg' });
    expect(fetchMock).toHaveBeenCalledWith('/api/receipts/12/files/34?size=preview', { headers: { Authorization: 'Bearer abc.def' } });
  });

  it('reports a missing picture so the screen can say "Picture missing"', async () => {
    stub(new Response(JSON.stringify({ error: 'Picture missing' }), { status: 404 }));
    expect(await fetchReceiptPicture(1, 2, 'original')).toEqual({ ok: false, missing: true });
  });

  it('does not call a sign-in failure a missing picture', async () => {
    stub(new Response('{}', { status: 401 }));
    expect(await fetchReceiptPicture(1, 2)).toEqual({ ok: false, missing: false });
  });

  it('releases the object URL it made', () => {
    stub(new Response('x'));
    releaseReceiptPicture({ ok: true, url: 'blob:picture-1', type: 'image/jpeg' });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:picture-1');
  });
});
