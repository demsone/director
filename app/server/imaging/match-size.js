// A darkroom fix hands back a picture at exactly the original's pixel size, in the original's format.
// Image services answer at their own size (about 1–2K pixels), so the result is resampled
// with macOS sips. If the service changed the framing slightly, the result is scaled to cover
// and cropped from the centre, never stretched.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const sips = args => new Promise((resolve, reject) => execFile('/usr/bin/sips', args, { timeout: 120000 }, (err, out) => (err ? reject(err) : resolve(out))));

export async function pixelSize(file) {
  const out = await sips(['-g', 'pixelWidth', '-g', 'pixelHeight', file]);
  const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]); const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
  if (!w || !h) throw new Error(`could not read the size of ${path.basename(file)}`);
  return { width: w, height: h };
}

const FORMATS = { '.jpg': ['jpeg', '.jpg', 'image/jpeg'], '.jpeg': ['jpeg', '.jpg', 'image/jpeg'], '.heic': ['jpeg', '.jpg', 'image/jpeg'], '.png': ['png', '.png', 'image/png'], '.tif': ['tiff', '.tif', 'image/tiff'], '.tiff': ['tiff', '.tif', 'image/tiff'] };

// bytes: the service's picture; source: the original's absolute path.
// Returns { bytes, mime, ext, size: {width,height}, serviceSize: {width,height} }.
export async function matchOriginalSize(bytes, source) {
  const target = await pixelSize(source);
  const dir = path.join(os.tmpdir(), `director-match-${crypto.randomBytes(6).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const input = path.join(dir, 'in');
    await fs.writeFile(input, bytes);
    const got = await pixelSize(input);
    // The original may be stored on its side with an orientation tag: match its shape.
    let { width: W, height: H } = target;
    if ((got.width > got.height) !== (W > H) && W !== H) [W, H] = [H, W];
    const [format, ext, mime] = FORMATS[path.extname(source).toLowerCase()] || FORMATS['.png'];
    const out = path.join(dir, `out${ext}`);
    const f = Math.max(W / got.width, H / got.height);
    const sw = Math.max(W, Math.round(got.width * f)); const sh = Math.max(H, Math.round(got.height * f));
    const opts = format === 'jpeg' ? ['-s', 'formatOptions', '95'] : [];
    await sips(['-s', 'format', format, ...opts, '-z', String(sh), String(sw), input, '--out', out]);
    if (sw !== W || sh !== H) await sips(['-c', String(H), String(W), out]);
    const final = await pixelSize(out);
    if (final.width !== W || final.height !== H) throw new Error(`resampled to ${final.width}×${final.height}, not ${W}×${H}`);
    return { bytes: await fs.readFile(out), mime, ext, size: final, serviceSize: got };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
