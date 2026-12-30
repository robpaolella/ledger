import { luminance, photoWarnings } from './photoQuality';

export interface Shot { file: File; preview: string | null; overlap: string | null; warnings: string[] }

export function canvas(width: number, height: number) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(width)); c.height = Math.max(1, Math.round(height));
  return c;
}

export function context(c: HTMLCanvasElement) {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('This browser cannot preview the photo.');
  return ctx;
}

export async function checkPhoto(file: File): Promise<Shot> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1000 / Math.max(image.width, image.height));
    const preview = canvas(image.width * scale, image.height * scale);
    context(preview).drawImage(image, 0, 0, preview.width, preview.height);
    // Leave a little leading above the two baseline rows so the first line is readable.
    const strip = canvas(preview.width, preview.height * 0.09);
    context(strip).drawImage(preview, 0, preview.height - strip.height, strip.width, strip.height, 0, 0, strip.width, strip.height);
    const s = Math.min(1, 320 / image.width, 640 / image.height);
    const sample = canvas(image.width * s, image.height * s);
    const ctx = context(sample);
    ctx.drawImage(image, 0, 0, sample.width, sample.height);
    const warnings = photoWarnings(luminance(ctx.getImageData(0, 0, sample.width, sample.height).data), sample.width);
    return { file, warnings, preview: preview.toDataURL('image/jpeg', 0.86), overlap: strip.toDataURL('image/jpeg', 0.9) };
  } catch {
    // Some phones can capture HEIC but cannot decode it in the browser. The
    // private reader accepts the original; lack of a preview is not a quality verdict.
    return { file, preview: null, overlap: null, warnings: ['No preview on this device. Check the photo in Photos.'] };
  } finally { URL.revokeObjectURL(url); }
}

// The guide sits over centred object-fit: cover video. Save only the region the
// person framed, so the bottom strip of that photo aligns with the next frame.
export function framedRegion(video: HTMLVideoElement, guide: HTMLElement) {
  const view = video.getBoundingClientRect(), frame = guide.getBoundingClientRect();
  const scale = Math.max(view.width / video.videoWidth, view.height / video.videoHeight);
  return [
    (frame.left - view.left + (video.videoWidth * scale - view.width) / 2) / scale,
    (frame.top - view.top + (video.videoHeight * scale - view.height) / 2) / scale,
    frame.width / scale, frame.height / scale,
  ] as const;
}

export async function shoot(video: HTMLVideoElement, guide: HTMLElement, section: number) {
  const rect = framedRegion(video, guide);
  const output = canvas(rect[2], rect[3]);
  context(output).drawImage(video, ...rect, 0, 0, output.width, output.height);
  const blob = await new Promise<Blob | null>(resolve => output.toBlob(resolve, 'image/jpeg', 0.93));
  if (!blob) throw new Error('The photo could not be captured. Try again.');
  return new File([blob], `section-${section}.jpg`, { type: blob.type });
}
