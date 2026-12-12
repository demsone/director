// Refocus: removes slight focus blur on this Mac, free, at full resolution, without redrawing the
// picture (refocus.py). The model and its Python libraries live in
// ~/Library/Application Support/Director/refocus/ and are set up once from Retouch.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../db.js';
import { ServiceError } from './venice.js';
import { readTiffRGB16, writeTiff16 } from './tiff16.js';
import { houseFormat, dpiOf } from './finish.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export const REFOCUS_DIR = process.env.DIRECTOR_REFOCUS_DIR || path.join(DATA_DIR, 'refocus');
const PYTHON = path.join(REFOCUS_DIR, 'venv', 'bin', 'python');
// Each model comes from its authors' GitHub release.
const MODELS = {
  // Restormer single-image defocus deblurring (MIT licence).
  refocus: { file: 'restormer-defocus.pth', script: 'refocus.py', bytes: 104700429,
    url: 'https://github.com/swz30/Restormer/releases/download/v1.0/single_image_defocus_deblurring.pth' },
};
const weightsOf = (m) => path.join(REFOCUS_DIR, MODELS[m].file);
const hasWeights = (m) => { try { return fs.statSync(weightsOf(m)).size === MODELS[m].bytes; } catch { return false; } };
const TORCH = 'torch==2.10.0';

// How wide the blur is. The model was trained on photos about 1680 px wide, so the photo is
// worked on at that size ('normal'), at twice it for a hair-off miss, or smaller for a clearly soft
// one; only the detail it recovers is added back onto the full-size picture.
const TRAINED_PX = 1680;
export const BLUR_SIZES = {
  slight: { label: 'Slight', factor: 2 },
  normal: { label: 'Normal', factor: 1 },
  strong: { label: 'Strong', factor: 0.7 },
};

const setup = { running: false, step: '', error: '' };

/** ready: Refocus can run; downloadMb: what setup still downloads. */
export function refocusStatus() {
  const python = fs.existsSync(PYTHON);
  const weights = hasWeights('refocus');
  const missing = Object.keys(MODELS).filter((m) => !hasWeights(m));
  return {
    ready: python && weights && !setup.running,
    python, weights, setup: { ...setup }, dir: REFOCUS_DIR,
    downloadMb: Math.round(missing.reduce((a, m) => a + MODELS[m].bytes, 0) / 1e6),
  };
}

function findUv() {
  const home = os.homedir();
  return [path.join(home, '.local/bin/uv'), '/opt/homebrew/bin/uv', '/usr/local/bin/uv', path.join(home, '.cargo/bin/uv')].find((p) => fs.existsSync(p)) || null;
}

/** Sets up Refocus once: a Python environment with PyTorch, and the model (about 105 MB). */
export function startRefocusSetup() {
  if (setup.running) return refocusStatus();
  Object.assign(setup, { running: true, step: 'Starting', error: '' });
  (async () => {
    await fsp.mkdir(REFOCUS_DIR, { recursive: true });
    if (!fs.existsSync(PYTHON)) {
      const uv = findUv();
      if (!uv) throw new Error('Refocus needs uv to set up Python. Install it (brew install uv) and try again.');
      setup.step = 'Setting up Python';
      await run(uv, ['venv', '-p', '3.13', path.join(REFOCUS_DIR, 'venv')], { timeout: 600000 });
      setup.step = 'Installing PyTorch (about 400 MB)';
      await run(uv, ['pip', 'install', '-p', PYTHON, TORCH], { timeout: 1800000, maxBuffer: 1 << 24 });
    }
    for (const m of Object.keys(MODELS)) {
      if (hasWeights(m)) continue;
      setup.step = `Downloading the ${m} model (${Math.round(MODELS[m].bytes / 1e6)} MB)`;
      const res = await fetch(MODELS[m].url);
      if (!res.ok) throw new Error(`The ${m} model could not be downloaded (${res.status}).`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== MODELS[m].bytes) throw new Error(`The ${m} model download was incomplete. Try again.`);
      await fsp.writeFile(`${weightsOf(m)}.part`, buf);
      await fsp.rename(`${weightsOf(m)}.part`, weightsOf(m));
    }
  })().then(() => Object.assign(setup, { running: false, step: '', error: '' }))
    .catch((e) => Object.assign(setup, { running: false, step: '', error: e.message || String(e) }));
  return refocusStatus();
}

/**
 * Refocuses sourcePath. strength 0.25–1.5 (1 = the model's full result); blur 'slight' | 'normal' | 'strong'.
 * Returns { bytes, ext, savedSize } in the house format (raw/TIFF → 16-bit TIFF, JPEG → JPEG).
 */
export async function refocus({ sourcePath, strength = 1, blur = 'normal', signal, onProgress }) {
  if (!refocusStatus().ready) throw new ServiceError('REFOCUS_NOT_SET_UP', 'Refocus is not set up yet. Use Set up Refocus first.', 400);
  return runModel({ model: 'refocus', sourcePath, signal, onProgress, factor: 1,
    args: (w, h) => [String(strength), String(Math.min(1, (TRAINED_PX / Math.max(w, h)) * (BLUR_SIZES[blur] || BLUR_SIZES.normal).factor))] });
}

async function runModel({ model, sourcePath, signal, onProgress, factor, args, check, dpi: dpiIn }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'director-local-'));
  try {
    // The full-size picture, 16 bits where the source has them, in its own colour profile.
    const tif = path.join(dir, 'in.tif');
    await run('/usr/bin/sips', ['-s', 'format', 'tiff', sourcePath, '--out', tif], { timeout: 240000 });
    let t = readTiffRGB16(await fsp.readFile(tif));
    check?.(t.w, t.h);
    let icc = t.icc;
    if (!icc) { try { const p = path.join(dir, 'src.icc'); await run('/usr/bin/sips', ['-x', p, sourcePath]); icc = await fsp.readFile(p); } catch { /* none */ } }
    const { w: W, h: H, spp, orientation } = t;
    const n = W * H;
    const rgb = new Uint16Array(n * 3);
    for (let i = 0, j = 0; i < n; i++, j += spp) { rgb[i * 3] = t.data16[j]; rgb[i * 3 + 1] = t.data16[j + 1]; rgb[i * 3 + 2] = t.data16[j + 2]; }
    t = null;
    const inRaw = path.join(dir, 'in.raw'); const outRaw = path.join(dir, 'out.raw');
    await fsp.writeFile(inRaw, Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength));

    await new Promise((resolve, reject) => {
      const proc = spawn(PYTHON, [path.join(here, MODELS[model].script), weightsOf(model), inRaw, outRaw, String(W), String(H), ...args(W, H)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = ''; let buf = '';
      const stop = () => proc.kill('SIGTERM');
      signal?.addEventListener('abort', stop);
      proc.stdout.on('data', (c) => {
        buf += c;
        for (let i; (i = buf.indexOf('\n')) >= 0;) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          const m = /^progress (\d+) (\d+)/.exec(line);
          if (m) onProgress?.(Number(m[1]) / Number(m[2]));
        }
      });
      proc.stderr.on('data', (c) => { err = (err + c).slice(-4000); });
      proc.on('error', (e) => reject(new ServiceError('LOCAL_FAILED', `Refocus could not start: ${e.message}`, 500)));
      proc.on('close', (code) => {
        signal?.removeEventListener('abort', stop);
        if (signal?.aborted) return reject(new ServiceError('CANCELLED', 'Stopped.', 499));
        if (code !== 0) return reject(new ServiceError('LOCAL_FAILED', `Refocus failed: ${(err.trim().split('\n').pop() || `exit ${code}`).slice(0, 300)}`, 500));
        resolve();
      });
    });

    const out = await fsp.readFile(outRaw);
    const data16 = new Uint16Array(out.buffer, out.byteOffset, out.byteLength / 2);
    const ow = W * factor; const oh = H * factor;
    const dpi = dpiIn || await dpiOf(sourcePath);
    const tiff = writeTiff16({ w: ow, h: oh, spp: 3, data16, icc, dpi, orientation });
    const [w, h] = orientation >= 5 && orientation <= 8 ? [oh, ow] : [ow, oh];
    const format = houseFormat(sourcePath);
    if (format === 'tiff16') return { bytes: tiff, ext: '.tif', savedSize: `${w}×${h}` };
    const mid = path.join(dir, 'mid.tif'); const fin = path.join(dir, format === 'jpeg' ? 'out.jpg' : 'out.png');
    await fsp.writeFile(mid, tiff);
    await run('/usr/bin/sips', ['-s', 'format', format, ...(format === 'jpeg' ? ['-s', 'formatOptions', '95'] : []), mid, '--out', fin], { timeout: 240000 });
    return { bytes: await fsp.readFile(fin), ext: path.extname(fin), savedSize: `${w}×${h}` };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}
