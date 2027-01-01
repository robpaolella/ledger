import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { liveHint, luminance, photoWarnings } from '../../client/src/components/receipts/photoQuality';

// The approved camera guide warns about light, movement and soft print, without
// reading receipt content. Use the same invented Target receipt as the reader trial.
const receipt = fileURLToPath(new URL('./fixtures/receipts/target-clean.png', import.meta.url));
async function frame(treatment: 'normal' | 'dark' | 'soft') {
  let photo = sharp(receipt).resize({ width: 320 });
  if (treatment === 'dark') photo = photo.linear(0.12);
  if (treatment === 'soft') photo = photo.blur(4);
  const { data, info } = await photo.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { pixels: luminance(new Uint8ClampedArray(data)), width: info.width };
}

it('warns about soft print after a shot without rejecting a normally focused receipt', async () => {
  const clean = await frame('normal'), soft = await frame('soft');
  expect(photoWarnings(clean.pixels, clean.width)).toEqual([]);
  expect(photoWarnings(soft.pixels, soft.width)).toEqual(['Blurry. Hold still and retake.']);
});

it('prioritizes low light, then movement between frames, and clears the hint once steady', async () => {
  const bright = await frame('normal'), dark = await frame('dark');
  expect(liveHint(dark.pixels, bright.pixels)).toBe('Too dark. Move to brighter light.');
  expect(photoWarnings(dark.pixels, dark.width)).toContain('Too dark. Move to brighter light.');
  expect(liveHint(bright.pixels, dark.pixels)).toBe('Hold still…');
  expect(liveHint(bright.pixels, bright.pixels)).toBe('');
});
