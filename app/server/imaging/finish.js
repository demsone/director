// Turns a fix into a file that belongs next to its source:
// - raw (NEF and others) and TIFF sources → 16-bit TIFF for Lightroom (never PNG);
// - JPEG → JPEG (quality 95), PNG → PNG.
// Colour: the services see and return sRGB; the result is converted back into the source's own
// colour profile (Display P3 for a NEF as macOS renders it, ProPhoto or Adobe RGB for a TIFF from
// Lightroom) and that profile is embedded.
// Size: 'match' gives exactly the source's pixel size (scaled to cover and cropped from the centre,
// never stretched), 'longest' a set long side (Print Ready), 'none' the result's own size.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pixelSize } from './match-size.js';
import { readTiff8, writeTiff16 } from './tiff16.js';

const run = promisify(execFile);
const sips = (args) => run('/usr/bin/sips', args, { timeout: 240000, maxBuffer: 1 << 20 });
export const SRGB = '/System/Library/ColorSync/Profiles/sRGB Profile.icc';
export const RAW = /\.(nef|nrw|cr2|cr3|crw|arw|srf|sr2|raf|orf|rw2|pef|dng|3fr|iiq|erf|mos|mrw|x3f|srw|rwl)$/i;

/** 'tiff16' for raw and TIFF sources, otherwise the source's own kind. */
export function houseFormat(sourcePath) {
  const ext = path.extname(sourcePath).toLowerCase();
  if (RAW.test(ext) || ext === '.tif' || ext === '.tiff') return 'tiff16';
  if (['.jpg', '.jpeg', '.heic', '.heif'].includes(ext)) return 'jpeg';
  if (ext === '.png') return 'png';
  return 'tiff16';
}

export async function dpiOf(file) {
  try {
    const out = (await sips(['-g', 'dpiWidth', file])).stdout;
    const v = Number(/dpiWidth:\s*([\d.]+)/.exec(out)?.[1]);
    return v > 1 ? v : 300;
  } catch { return 300; }
}

/**
 * input: { bytes } (a service's picture, sRGB) or { file } (a local file, kept in its own colour);
 * fit: 'match' | 'longest' | 'none'; longest: pixels; dpi: written into the file (default: the source's).
 * Returns { bytes, ext, serviceSize, savedSize, format }.
 */
export async function finishPicture({ bytes, file, sourcePath, fit = 'match', longest, dpi }) {
  const format = houseFormat(sourcePath);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'director-finish-'));
  try {
    let input = file;
    let serviceSize = '';
    const profileArgs = [];
    if (bytes) {
      input = path.join(dir, 'in');
      await fs.writeFile(input, bytes);
      const got = await pixelSize(input);
      serviceSize = `${got.width}×${got.height}`;
      // Services answer in sRGB: say so, then convert into the source's colour profile.
      const tagged = path.join(dir, 'tagged.png');
      await sips(['-s', 'format', 'png', '-e', SRGB, input, '--out', tagged]);
      input = tagged;
      const icc = path.join(dir, 'source.icc');
      try { await sips(['-x', icc, sourcePath]); await fs.access(icc); profileArgs.push('-m', icc); } catch { /* no profile: stays sRGB */ }
    }

    // Size, on a lossless TIFF in between.
    const mid = path.join(dir, 'mid.tif');
    let crop = null;
    const sizeArgs = [];
    if (fit === 'match') {
      const got = await pixelSize(input);
      let { width: W, height: H } = await pixelSize(sourcePath);
      // A portrait original may be stored on its side with a rotate tag: match its shape.
      if ((got.width > got.height) !== (W > H) && W !== H) [W, H] = [H, W];
      const f = Math.max(W / got.width, H / got.height);
      const sw = Math.max(W, Math.round(got.width * f)); const sh = Math.max(H, Math.round(got.height * f));
      sizeArgs.push('-z', String(sh), String(sw));
      if (sw !== W || sh !== H) crop = [H, W];
    } else if (fit === 'longest') {
      sizeArgs.push('-Z', String(longest));
    }
    await sips(['-s', 'format', 'tiff', ...sizeArgs, ...profileArgs, input, '--out', mid]);
    if (crop) await sips(['-c', String(crop[0]), String(crop[1]), mid]);
    const outDpi = dpi || await dpiOf(sourcePath);

    // sips keeps a source's rotate tag (portrait NEFs are stored on their side); so does Director.
    let t = null;
    try { t = readTiff8(await fs.readFile(mid)); } catch { /* 16-bit already: handled below */ }
    let out; let ext;
    if (format === 'tiff16') {
      if (t) out = writeTiff16({ ...t, dpi: outDpi });
      else {
        // Already 16-bit (a 16-bit TIFF that was not resized): keep sips's file, with the resolution set.
        await sips(['-s', 'dpiWidth', String(outDpi), '-s', 'dpiHeight', String(outDpi), mid]);
        out = await fs.readFile(mid);
      }
      ext = '.tif';
    } else {
      const fin = path.join(dir, format === 'jpeg' ? 'out.jpg' : 'out.png');
      await sips(['-s', 'format', format, ...(format === 'jpeg' ? ['-s', 'formatOptions', '95'] : []),
        '-s', 'dpiWidth', String(outDpi), '-s', 'dpiHeight', String(outDpi), mid, '--out', fin]);
      out = await fs.readFile(fin); ext = path.extname(fin);
    }
    // The size as you see it: width and height swap for a picture stored on its side.
    let w; let h;
    if (t) { [w, h] = t.orientation >= 5 && t.orientation <= 8 ? [t.h, t.w] : [t.w, t.h]; }
    else { const check = path.join(dir, `check${ext}`); await fs.writeFile(check, out); ({ width: w, height: h } = await pixelSize(check)); }
    return { bytes: out, ext, serviceSize, savedSize: `${w}×${h}`, format };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
