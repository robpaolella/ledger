export function luminance(rgba: Uint8ClampedArray) {
  const pixels = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = (77 * rgba[4 * i] + 150 * rgba[4 * i + 1] + 29 * rgba[4 * i + 2]) >> 8;
  }
  return pixels;
}

export function liveHint(frame: Uint8Array, previous?: Uint8Array) {
  let light = 0, change = 0;
  for (let i = 0; i < frame.length; i++) {
    light += frame[i];
    if (previous?.length === frame.length) change += Math.abs(previous[i] - frame[i]);
  }
  if (light / frame.length < 65) return 'Too dark. Move to brighter light.';
  if (change / frame.length > 18) return 'Hold still…';
  return '';
}

// The variance of the four-neighbour Laplacian is scale dependent. Compare only
// downsampled photos, and use it as advice, never as a condition for uploading.
export function photoWarnings(frame: Uint8Array, width: number) {
  let sum = 0, squared = 0, count = 0;
  for (let i = width + 1; i < frame.length - width; i++) {
    if (i % width === 0 || i % width === width - 1) continue;
    const edge = frame[i - 1] + frame[i + 1] + frame[i - width] + frame[i + width] - 4 * frame[i];
    sum += edge; squared += edge * edge; count++;
  }
  const warnings = [];
  if (count && squared / count - (sum / count) ** 2 < 100) warnings.push('Blurry. Hold still and retake.');
  const dark = liveHint(frame);
  if (dark) warnings.push(dark);
  return warnings;
}
