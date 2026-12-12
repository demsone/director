// Retouch: a darkroom for fixing a photograph with AI image services (ported from MISE Studio's
// "This picture" tools). It never regenerates a scene: every fix keeps the photograph and changes
// only what was asked. Originals are linked in place and never changed; each fix is a new version
// saved in Director's data folder, which can be saved next to the original (never overwriting).
//
// Image services and their keys live in providers.json in Director's data folder (readable by this
// user only). They are never sent to the window: it only sees whether a key is saved.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db, now, newId, DATA_DIR, FILES_DIR, transaction, getSettings } from './db.js';
import { resolveModel, imagePart, completeJson, friendlyError } from './llm.js';
import { linkFile } from './routes.js';
import { veniceClient, priceOf, ServiceError } from './imaging/venice.js';
import { codexClient, findCodex, CODEX_MODELS, codexProfile } from './imaging/codex.js';
import { customClient } from './imaging/custom.js';
import { pixelSize } from './imaging/match-size.js';
import { finishPicture, SRGB } from './imaging/finish.js';
import { refocus, refocusStatus, startRefocusSetup, BLUR_SIZES } from './imaging/refocus.js';

const run = promisify(execFile);
export const RETOUCH_DIR = path.join(DATA_DIR, 'retouch');
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const MISE_PROVIDERS_FILE = path.join(os.homedir(), 'Library', 'Application Support', 'MISE', 'providers.json');
const MODEL_CACHE_MS = 10 * 60 * 1000;
const MAX_JOBS_KEPT = 60;

db.exec(`
CREATE TABLE IF NOT EXISTS retouch_photos (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES files(id),
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retouch_versions (
  id TEXT PRIMARY KEY,
  photo_id TEXT NOT NULL REFERENCES retouch_photos(id) ON DELETE CASCADE,
  parent_id TEXT,
  file_id TEXT NOT NULL REFERENCES files(id),
  path TEXT NOT NULL,
  tool TEXT NOT NULL,
  service TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  cost_usd REAL,
  service_size TEXT NOT NULL DEFAULT '',
  saved_size TEXT NOT NULL DEFAULT '',
  saved_to TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS retouch_versions_photo ON retouch_versions(photo_id, created_at);
`);
// Lightroom Edit In: the file Lightroom made for Director (return_path), and where Director keeps
// that file as it was before the first Send back (the photo's "Original" then points there).
for (const col of ['return_path', 'returned_at']) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('retouch_photos') WHERE name = ?").get(col)) db.exec(`ALTER TABLE retouch_photos ADD COLUMN ${col} TEXT`);
}

// ---------------------------------------------------------------- the fixes
export const TOOLS = {
  refocus: { label: 'Refocus', working: 'Refocusing on this Mac', sameSize: false, suffix: 'refocused' },
  sharpen: { label: 'Sharpen', working: 'Sharpening', sameSize: true, suffix: 'sharpened' },
  denoise: { label: 'Denoise', working: 'Denoising', sameSize: true, suffix: 'denoised' },
  dust: { label: 'Dust & Scratches', working: 'Cleaning dust and scratches', sameSize: true, suffix: 'cleaned' },
  spots: { label: 'Remove Sensor Spots', working: 'Removing sensor spots', sameSize: true, suffix: 'spotted' },
  fringe: { label: 'Fix Fringing', working: 'Fixing fringing', sameSize: true, suffix: 'defringed' },
  tones: { label: 'Recover Highlights / Shadows', working: 'Recovering highlights and shadows', sameSize: true, suffix: 'recovered' },
  straighten: { label: 'Straighten / Perspective', working: 'Straightening', sameSize: true, suffix: 'straightened' },
  restore: { label: 'Restore Old Photo', working: 'Restoring', sameSize: true, suffix: 'restored' },
  fix: { label: 'Fix', working: 'Fixing', sameSize: true, suffix: 'fixed' },
  mask: { label: 'Fix painted area', working: 'Fixing the painted area', sameSize: true, suffix: 'fixed-area' },
  upscale: { label: 'Upscale', working: 'Upscaling', sameSize: false },
  print: { label: 'Print Ready', working: 'Making it print ready', sameSize: false },
  background: { label: 'Remove background', working: 'Removing the background', sameSize: false, suffix: 'no-background' },
};
// Tools that are a fixed instruction, like Sharpen. Any edit service can run them.
const PRESET_TOOLS = ['sharpen', 'denoise', 'dust', 'spots', 'fringe', 'tones', 'straighten', 'restore'];
export const PROMPT_TOOLS = [...PRESET_TOOLS, 'fix'];
const VENICE_ONLY = ['mask', 'upscale', 'background'];

// Print sizes: the long side in inches, printed at 300 pixels per inch.
export const PRINT_SIZES = {
  '8x10': { label: '8×10 in', inches: 10 },
  'A4': { label: 'A4', inches: 11.69 },
  '11x14': { label: '11×14 in', inches: 14 },
  'A3': { label: 'A3', inches: 16.54 },
  'A2': { label: 'A2', inches: 23.39 },
  'A1': { label: 'A1', inches: 33.11 },
};
const PPI = 300;

// Sharpen: an AI restoration of a soft or blurred photograph, not a sharpening filter.
export const SHARPEN_PROMPT = 'This is a real photograph that is very slightly out of focus (the focus ring was turned a fraction too far). Your only job is to remove that slight focus blur, the way a perfect deconvolution would: the same pixels, a little crisper. This is NOT a retouch, beauty edit or re-render.\n\n'
  + 'THE FACE AND EYES ARE LOCKED. Do not redraw, reshape, enlarge, brighten, recolour, whiten or "fix" the eyes, irises, pupils, eyelids, lashes, brows, gaze direction, catchlights, makeup, lips, nose, skin or face shape. Do not change the expression. If in doubt, leave the face as it is; a slightly soft eye is far better than a different eye. Do not smooth or retouch skin; keep every pore, mark and hair.\n\n'
  + 'Keep everything else exactly as it is: the framing and crop, the composition, every subject and object, the exact colours, white balance, saturation, contrast and brightness (do not add contrast or saturation), the light and shadows, the background blur and the mood. Fabric patterns, text, tiles and other repeating detail must keep their exact shape, spacing and colour: never invent a new pattern. Do not add, remove, restyle or move anything.\n\n'
  + 'Sharpen gently: no halos, no ringing, no crunchy or over-sharpened texture, no plastic or painted look, no HDR look; keep the natural sensor grain. One single photograph with the same aspect ratio.';
const KEEP = 'Keep everything else exactly as it is: the framing and crop, composition, every subject and object, expressions, colours, tones, light, shadows and mood. Do not add, remove, restyle or move anything; do not beautify, smooth skin, change faces, eyes or expressions, or invent detail the original does not suggest. Do not change contrast, saturation or white balance. One single photograph with the same aspect ratio.';
const PRESETS = {
  sharpen: SHARPEN_PROMPT,
  denoise: `Remove the digital noise from this photograph (high-ISO luminance and colour noise, blotchy shadows). Keep real texture and fine detail: hair, skin pores, fabric, foliage and edges must stay crisp, not smeared or waxy. Keep a fine, natural, even grain so it still looks like a photograph. ${KEEP}`,
  dust: `This photograph is a scan of film or a print. Remove the dust specks, hairs, lint, scratches and small blemishes that came from the film, the print or the scanner. Keep the film grain exactly as it is and do not remove anything that is really part of the scene (stars, freckles, raindrops, texture). ${KEEP}`,
  spots: `Remove the sensor dust spots from this photograph: the soft, round, darker blobs that sit in the same place on every frame, most visible in skies, walls and other plain areas. Fill each one so it matches its surroundings, including the grain. Change nothing else. ${KEEP}`,
  fringe: `Remove the chromatic aberration from this photograph: the purple, magenta, green or cyan fringes along high-contrast edges (branches against the sky, window frames, backlit hair, bright highlights). Make those edges neutral and clean, as the lens should have drawn them. Do not change any real colours in the scene. ${KEEP}`,
  tones: 'Recover the highlights and shadows of this photograph, like careful darkroom dodging and burning. Bring back detail and texture in the bright areas (skies, clouds, white clothing, skin highlights) and open the deep shadows just enough to see what is in them, without lifting the blacks to grey and without the flat, haloed HDR look. Keep the overall exposure, contrast, colour, mood and the photographer\'s intent. Keep the framing, crop, composition, every subject and object exactly as they are; do not add, remove or invent anything. One single photograph with the same aspect ratio.',
  straighten: 'Straighten this photograph: level a tilted horizon and correct converging verticals so that buildings and other upright lines stand straight, as a shift lens or a careful perspective correction would. Crop only as little as needed to remove the empty corners the correction leaves, and keep the subject and composition. Do not add, remove, restyle or move anything, and do not change colours, tones, light or mood. One single photograph with the same aspect ratio.',
  restore: 'Restore this old photograph or scan of an old print. Repair cracks, tears, creases, stains, spots, scratches and missing corners; bring back the faded contrast and correct the colour shift of age (yellowing, magenta or cyan cast) so it looks as it did when it was new. Keep it a photograph of its time: keep its grain, softness and character, keep black and white as black and white, and do not colourise, modernise or invent faces or detail that is not there. Keep the people, their faces and expressions, the framing and the composition exactly as they are. One single photograph with the same aspect ratio.',
};
const FIX_PROMPT = (note) => `This is a finished photograph. Make only this fix: ${note}\n\nKeep everything else exactly as it is: the framing and crop, composition, every subject and object, expressions, colours, tones, light, shadows, grain and mood. Do not add, remove, restyle or move anything that the fix does not need; do not beautify or invent detail. One single photograph with the same aspect ratio.`;
const MASK_PROMPT = (note) => `Image 2 is a mask. Change only the area that is white in image 2; keep everything else in image 1 exactly as it is, pixel for pixel. Blend the change seamlessly, matching the surrounding light, colour and grain. Fix: ${note}`;

// ---------------------------------------------------------------- image services
const DEFAULTS = { venice: { apiKey: '', safeMode: true, includedModels: '' }, codex: { path: '', model: 'gpt-6.3-astra:medium' }, custom: [] };
const hint = (key) => (key ? `••••${key.slice(-4)}` : '');
const text = (v, max = 400) => String(v ?? '').trim().slice(0, max);

class Services {
  constructor() {
    this.config = structuredClone(DEFAULTS);
    this.cache = new Map();
    this.codexPath = null;
  }

  async load() {
    try {
      const saved = JSON.parse(await fsp.readFile(PROVIDERS_FILE, 'utf8'));
      this.config = {
        venice: { ...DEFAULTS.venice, ...saved.venice },
        codex: { ...DEFAULTS.codex, ...saved.codex, model: codexProfile(saved.codex?.model) ? saved.codex.model : DEFAULTS.codex.model },
        custom: Array.isArray(saved.custom) ? saved.custom : [],
      };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[retouch] image services settings unreadable: ${err.message}`);
    }
    this.codexPath = await findCodex(this.config.codex.path);
    return this;
  }

  async save() {
    const tmp = `${PROVIDERS_FILE}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.config, null, 1), { mode: 0o600 });
    await fsp.rename(tmp, PROVIDERS_FILE);
  }

  status() {
    const c = this.config;
    let mise = false;
    try { mise = !!JSON.parse(fs.readFileSync(MISE_PROVIDERS_FILE, 'utf8')).venice?.apiKey; } catch { /* no MISE here */ }
    return {
      venice: { configured: !!c.venice.apiKey, keyHint: hint(c.venice.apiKey), safeMode: c.venice.safeMode !== false },
      codex: { found: !!this.codexPath, path: this.codexPath || '', model: c.codex.model, models: CODEX_MODELS },
      custom: c.custom.map((s) => ({ id: s.id, name: s.name, baseUrl: s.baseUrl, models: s.models || [], configured: !!s.baseUrl, keyHint: hint(s.apiKey) })),
      miseAvailable: mise,
    };
  }

  // A key is replaced only when a new one is typed; removeKey clears it.
  async update(patch = {}) {
    const c = this.config;
    if (patch.venice) {
      if (typeof patch.venice.apiKey === 'string' && patch.venice.apiKey.trim()) c.venice.apiKey = text(patch.venice.apiKey, 300);
      if (patch.venice.removeKey === true) c.venice.apiKey = '';
      if ('safeMode' in patch.venice) c.venice.safeMode = patch.venice.safeMode !== false;
      this.cache.clear();
    }
    if (patch.codex) {
      if ('model' in patch.codex) {
        if (!CODEX_MODELS.some((m) => m.id === patch.codex.model)) throw new ServiceError('BAD_MODEL', 'ChatGPT pictures use Astra 6.3 Medium or High.', 400);
        c.codex.model = patch.codex.model;
      }
      if ('path' in patch.codex) {
        c.codex.path = text(patch.codex.path, 500);
        this.codexPath = await findCodex(c.codex.path);
      }
    }
    if (Array.isArray(patch.custom)) {
      c.custom = patch.custom.slice(0, 8).map((s) => {
        const old = c.custom.find((o) => o.id === s.id) || {};
        const baseUrl = text(s.baseUrl, 300);
        if (baseUrl && !/^https?:\/\//.test(baseUrl)) throw new ServiceError('BAD_ADDRESS', `${s.name || 'Service'}: the address must start with http:// or https://`, 400);
        return {
          id: /^custom-[a-z0-9]{6,}$/.test(s.id || '') ? s.id : `custom-${crypto.randomBytes(4).toString('hex')}`,
          name: text(s.name, 60) || 'Custom service', baseUrl,
          apiKey: s.removeKey ? '' : (typeof s.apiKey === 'string' && s.apiKey.trim() ? text(s.apiKey, 300) : old.apiKey || ''),
          models: (Array.isArray(s.models) ? s.models : String(s.models || '').split(',')).map((m) => text(m, 120)).filter(Boolean).slice(0, 20),
        };
      });
    }
    await this.save();
    return this.status();
  }

  // Copies MISE's image service settings on this Mac (Venice key, Codex, custom services).
  async importMise() {
    let saved;
    try { saved = JSON.parse(await fsp.readFile(MISE_PROVIDERS_FILE, 'utf8')); } catch { throw new ServiceError('NO_MISE', 'MISE\'s image service settings were not found on this Mac.', 404); }
    const c = this.config;
    if (saved.venice?.apiKey) c.venice = { ...c.venice, apiKey: saved.venice.apiKey, safeMode: saved.venice.safeMode !== false, includedModels: saved.venice.includedModels || '' };
    if (saved.codex) {
      if (saved.codex.path) c.codex.path = saved.codex.path;
      if (codexProfile(saved.codex.model)) c.codex.model = saved.codex.model;
    }
    if (Array.isArray(saved.custom) && saved.custom.length) c.custom = saved.custom;
    this.cache.clear();
    this.codexPath = await findCodex(c.codex.path);
    await this.save();
    return this.status();
  }

  venice() { return veniceClient({ apiKey: this.config.venice.apiKey }); }
  codex() { return codexClient({ codexPath: this.codexPath }); }
  custom(id) {
    const s = this.config.custom.find((x) => x.id === id);
    if (!s) throw new ServiceError('NO_SERVICE', 'That image service is not set up any more.', 404);
    return customClient({ name: s.name, baseUrl: s.baseUrl, apiKey: s.apiKey });
  }

  async veniceModels(type) {
    const hit = this.cache.get(type);
    if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return hit.data;
    const data = await this.venice().models(type);
    this.cache.set(type, { at: Date.now(), data });
    return data;
  }

  // As in MISE: models Venice runs itself (privacy "private") count as included with the plan.
  included(m) {
    if (!m) return false;
    const list = String(this.config.venice.includedModels || '').split(/[\s,]+/).filter(Boolean);
    return list.length ? list.includes(m.id) : m.model_spec?.privacy === 'private';
  }
  priceFor(m, options) { return m && this.included(m) ? null : priceOf(m, options); }

  // Services and the edit models each offers. Venice lists come from Venice itself, with prices.
  async list() {
    const out = [];
    if (this.config.venice.apiKey) {
      const entry = { id: 'venice', name: 'Venice', kind: 'venice', models: [], tools: Object.keys(TOOLS), error: null, balance: null, upscalePrice: { 2: null, 4: null } };
      try {
        const edit = await this.veniceModels('inpaint');
        const shown = edit.filter((m) => !m.model_spec?.offline).map((m) => ({ id: m.id, name: m.model_spec?.name || m.id, price: this.priceFor(m, { tool: 'edit' }), included: this.included(m) }));
        entry.models = [...shown.filter((m) => m.included), ...shown.filter((m) => !m.included)];
        try {
          const up = (await this.veniceModels('upscale'))[0];
          if (up && !this.included(up)) entry.upscalePrice = { 2: priceOf(up, { tool: 'upscale', scale: 2 }) ?? 0.02, 4: priceOf(up, { tool: 'upscale', scale: 4 }) ?? 0.08 };
        } catch { /* optional */ }
        try { entry.balance = await this.venice().balance(); } catch { /* optional (beta endpoint) */ }
      } catch (err) {
        entry.error = err.message;
      }
      out.push(entry);
    } else {
      out.push({ id: 'venice', name: 'Venice', kind: 'venice', models: [], tools: [], error: 'Add your Venice API key in Settings → Image Services.' });
    }
    out.push({
      id: 'codex', name: 'ChatGPT (Codex)', kind: 'codex', tools: PROMPT_TOOLS,
      models: CODEX_MODELS.map((m) => ({ id: m.id, name: m.name, price: null })), defaultModel: this.config.codex.model,
      error: this.codexPath ? null : 'Codex was not found on this Mac. Install Codex and sign in to ChatGPT.',
    });
    for (const s of this.config.custom) {
      out.push({ id: s.id, name: s.name, kind: 'custom', tools: PROMPT_TOOLS, models: (s.models || []).map((id) => ({ id, name: id, price: null })), error: s.baseUrl ? null : 'No address set' });
    }
    return out;
  }
}

export const services = await new Services().load();

// ---------------------------------------------------------------- photos and versions
function mapVersion(r) {
  return {
    id: r.id, photoId: r.photo_id, parentId: r.parent_id, fileId: r.file_id, path: r.path, tool: r.tool,
    service: r.service, model: r.model, note: r.note, prompt: r.prompt, costUsd: r.cost_usd,
    serviceSize: r.service_size, savedSize: r.saved_size, savedTo: r.saved_to, createdAt: r.created_at,
    missing: !fs.existsSync(r.path),
  };
}

function hydratePhoto(r, full = false) {
  const versions = db.prepare('SELECT * FROM retouch_versions WHERE photo_id = ? ORDER BY created_at').all(r.id).map(mapVersion);
  const out = {
    id: r.id, fileId: r.file_id, path: r.path, filename: r.filename, title: r.title,
    createdAt: r.created_at, updatedAt: r.updated_at, missing: !fs.existsSync(r.path),
    returnPath: r.return_path || null, returnedAt: r.returned_at || null,
    versionCount: versions.length, latestFileId: versions.length ? versions[versions.length - 1].fileId : null,
  };
  if (full) out.versions = versions;
  return out;
}

function getPhoto(id) {
  const r = db.prepare('SELECT * FROM retouch_photos WHERE id = ?').get(id);
  return r ? hydratePhoto(r, true) : null;
}

const previewOf = (fileId) => path.join(FILES_DIR, `${fileId}.preview.jpg`);
const fullOf = (fileId) => path.join(FILES_DIR, `${fileId}.full.jpg`);

// Removes a version's own file (Director's copy only) and its preview, unless used elsewhere.
function removeVersionFiles(v) {
  if (v.path.startsWith(RETOUCH_DIR + path.sep)) fs.rmSync(v.path, { force: true });
  const used = db.prepare('SELECT 1 FROM record_sources WHERE file_id = ? UNION SELECT 1 FROM retouch_photos WHERE file_id = ?').get(v.file_id, v.file_id);
  let usedBySheet = false;
  try { usedBySheet = !!db.prepare('SELECT 1 FROM sheet_images WHERE file_id = ?').get(v.file_id); } catch { /* no sheets table */ }
  if (!used && !usedBySheet) {
    fs.rmSync(previewOf(v.file_id), { force: true });
    fs.rmSync(fullOf(v.file_id), { force: true });
    db.prepare('DELETE FROM files WHERE id = ?').run(v.file_id);
  }
}

// ---------------------------------------------------------------- jobs
const jobs = new Map();

function publicJob(j) {
  const { abort, ...rest } = j; // eslint-disable-line no-unused-vars
  return rest;
}

async function sipsJpeg(src, longest) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'director-retouch-'));
  const out = path.join(dir, 'in.jpg');
  const upright = path.join(dir, 'upright.bmp');
  // The services work in sRGB: convert to it, so they see the colours as they are. Going through
  // BMP turns the pixels upright: a portrait NEF is stored on its side with a rotate tag, and a
  // service that ignores the tag would otherwise see (and return) the photo sideways.
  await run('/usr/bin/sips', ['-Z', String(longest), '-m', SRGB, '-s', 'format', 'bmp', src, '--out', upright], { timeout: 120000 });
  await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', '-e', SRGB, upright, '--out', out], { timeout: 120000 });
  return { file: out, bytes: await fsp.readFile(out), cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

function startJob(input) {
  const photo = getPhoto(input.photoId);
  if (!photo) throw new ServiceError('NOT_FOUND', 'That photo is no longer in Retouch.', 404);
  const tool = String(input.tool || '');
  if (!TOOLS[tool]) throw new ServiceError('BAD_TOOL', 'Choose a fix.', 400);
  const source = input.versionId ? photo.versions.find((v) => v.id === input.versionId) : null;
  if (input.versionId && !source) throw new ServiceError('NOT_FOUND', 'That version no longer exists.', 404);
  const sourcePath = source ? source.path : photo.path;
  const sourceFileId = source ? source.fileId : photo.fileId;
  if (!fs.existsSync(sourcePath)) throw new ServiceError('MISSING', `The ${source ? 'version' : 'original'} file is missing: ${sourcePath}`, 404);
  const note = text(input.note, 2000);
  if ((tool === 'fix' || tool === 'mask') && !note) throw new ServiceError('NO_NOTE', 'Say what to fix first.', 400);
  if (tool === 'mask' && !input.mask) throw new ServiceError('NO_MASK', 'Paint over the area to fix first.', 400);
  const service = String(input.service || '');
  if (VENICE_ONLY.includes(tool) && service !== 'venice') throw new ServiceError('NOT_SUPPORTED', `${TOOLS[tool].label} needs Venice.`, 400);
  if (tool === 'print' && !PRINT_SIZES[input.printSize]) throw new ServiceError('NO_SIZE', 'Choose a print size.', 400);
  if (tool === 'refocus' && !refocusStatus().ready) throw new ServiceError('REFOCUS_NOT_SET_UP', 'Refocus is not set up yet. Use Set up Refocus first.', 400);
  const id = newId();
  const abort = new AbortController();
  const scale = Number(input.scale) === 4 ? 4 : 2;
  const job = {
    id, photoId: photo.id, tool, service: tool === 'refocus' ? 'local' : service, model: input.model || '', status: 'running',
    label: tool === 'upscale' ? `Upscaling ${scale}×` : tool === 'print' ? `Making it print ready (${PRINT_SIZES[input.printSize].label})` : TOOLS[tool].working,
    startedAt: now(), finishedAt: null, error: null, versionId: null, abort,
  };
  jobs.set(id, job);
  // Keep the list short: drop the oldest finished jobs.
  const finished = [...jobs.values()].filter((j) => j.status !== 'running');
  for (const j of finished.slice(0, Math.max(0, jobs.size - MAX_JOBS_KEPT))) jobs.delete(j.id);
  execute(job, { ...input, tool, note, scale, sourcePath, sourceFileId, parentId: source ? source.id : null, photo })
    .then((v) => { job.status = 'done'; job.versionId = v.id; })
    .catch((err) => {
      job.status = abort.signal.aborted ? 'cancelled' : 'failed';
      job.error = { code: err.code || 'FAILED', message: err.message || String(err) };
      if (job.status === 'failed') console.error(`[retouch] ${job.label} failed: ${err.message}`);
    })
    .finally(() => { job.finishedAt = now(); });
  return job;
}

// Print Ready: the exact pixel size for a print at 300 ppi, with 300 ppi written into the file.
// The full-size source is resized on this Mac. Only when the photo is small (under about 4000 px)
// and too small for the print is it first enlarged 2× with Venice's AI upscaler.
const AI_UPSCALE_LIMIT = 4000;
async function printReady(job, input, preview, temp) {
  const size = PRINT_SIZES[input.printSize];
  const target = Math.round(size.inches * PPI);
  const src = await pixelSize(input.sourcePath);
  const longest = Math.max(src.width, src.height);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'director-print-'));
  temp.push({ cleanup: () => fsp.rm(dir, { recursive: true, force: true }) });
  let from = input.sourcePath; let serviceSize = ''; let costUsd = null; let model;
  if (longest < target && longest < AI_UPSCALE_LIMIT) {
    if (!services.config.venice.apiKey) throw new ServiceError('NEEDS_VENICE', `This photo is ${longest} px on its long side; ${size.label} at ${PPI} ppi needs ${target} px. Enlarging it with AI needs Venice: add the key in Settings → Image Services.`, 400);
    job.service = 'venice';
    const s = await sipsJpeg(preview, 2048); temp.push(s);
    const up = (await services.venice().upscale({ image: s.bytes, scale: 2 })).images[0];
    from = path.join(dir, 'upscaled.png');
    await fsp.writeFile(from, up.bytes);
    const u = await pixelSize(from);
    serviceSize = `${u.width}×${u.height}`;
    const ups = await services.veniceModels('upscale').catch(() => []);
    costUsd = ups[0] && services.included(ups[0]) ? null : (priceOf(ups[0], { tool: 'upscale', scale: 2 }) ?? 0.02);
    model = `${size.label} at ${PPI} ppi · AI upscale 2×`;
  } else {
    job.service = 'local';
    model = `${size.label} at ${PPI} ppi${longest < target ? ' · enlarged on this Mac' : ''}`;
  }
  // A raw or TIFF source becomes a 16-bit TIFF; JPEG stays JPEG. 300 ppi is written into the file.
  const done = from === input.sourcePath
    ? await finishPicture({ file: from, sourcePath: input.sourcePath, fit: 'longest', longest: target, dpi: PPI })
    : await finishPicture({ bytes: await fsp.readFile(from), sourcePath: input.sourcePath, fit: 'longest', longest: target, dpi: PPI });
  return { bytes: done.bytes, ext: done.ext, serviceSize: serviceSize || done.serviceSize, savedSize: done.savedSize, model, costUsd };
}

async function execute(job, input) {
  const { tool, note, sourcePath, sourceFileId, photo } = input;
  const signal = job.abort.signal;
  const stopped = () => { if (signal.aborted) throw new ServiceError('CANCELLED', 'Stopped.', 499); };
  const preview = fs.existsSync(previewOf(sourceFileId)) ? previewOf(sourceFileId) : sourcePath;
  const prompt = PRESETS[tool] ? (note ? `${PRESETS[tool]}\n\nAlso: ${note}` : PRESETS[tool])
    : tool === 'fix' ? FIX_PROMPT(note)
      : tool === 'mask' ? MASK_PROMPT(note) : '';
  let picture; let model = input.model || ''; let costUsd = null;
  let printed = null;
  const temp = [];
  try {
    if (tool === 'refocus') {
      const blur = BLUR_SIZES[input.blur] ? input.blur : 'normal';
      const strength = Math.min(1.5, Math.max(0.25, Number(input.strength) || 1));
      const base = job.label;
      const r = await refocus({ sourcePath, strength, blur, signal, onProgress: (f) => { job.label = `${base} (${Math.round(f * 100)}%)`; } });
      job.label = base;
      model = `Restormer defocus · ${BLUR_SIZES[blur].label.toLowerCase()} blur · strength ${Math.round(strength * 100)}%`;
      printed = { bytes: r.bytes, ext: r.ext, serviceSize: '', savedSize: r.savedSize, model, costUsd: null };
    } else if (tool === 'print') {
      printed = await printReady(job, input, preview, temp);
      ({ model, costUsd } = printed);
    } else if (job.service === 'venice') {
      const v = services.venice();
      const safeMode = services.config.venice.safeMode !== false;
      if (tool === 'upscale') {
        const src = await sipsJpeg(preview, input.scale === 4 ? 1024 : 2048); temp.push(src);
        const ups = await services.veniceModels('upscale').catch(() => []);
        picture = (await v.upscale({ image: src.bytes, scale: input.scale })).images[0];
        model = `upscale ${input.scale}×`;
        costUsd = ups[0] && services.included(ups[0]) ? null : (priceOf(ups[0], { tool: 'upscale', scale: input.scale }) ?? (input.scale === 4 ? 0.08 : 0.02));
      } else if (tool === 'background') {
        const src = await sipsJpeg(preview, 2400); temp.push(src);
        picture = (await v.removeBackground({ image: src.bytes })).images[0];
        model = 'background remover';
      } else {
        if (!model) throw new ServiceError('NO_MODEL', 'Choose a Venice model.', 400);
        const models = await services.veniceModels('inpaint').catch(() => []);
        costUsd = services.priceFor(models.find((m) => m.id === model), { tool: 'edit' });
        const src = await sipsJpeg(preview, 2048); temp.push(src);
        const images = [src.bytes];
        if (tool === 'mask') images.push(Buffer.from(String(input.mask).replace(/^data:image\/png;base64,/, ''), 'base64'));
        picture = (await v.edit({ model, images, prompt, safeMode })).images[0];
      }
    } else if (job.service === 'codex') {
      model = codexProfile(model) ? model : services.config.codex.model;
      const src = await sipsJpeg(preview, 2048); temp.push(src);
      picture = (await services.codex().generate({ model: codexProfile(model).model, effort: codexProfile(model).effort, prompt, images: [src.file], signal })).images[0];
    } else if (job.service.startsWith('custom-')) {
      if (!model) throw new ServiceError('NO_MODEL', 'Choose a model for this service.', 400);
      const src = await sipsJpeg(preview, 2048); temp.push(src);
      picture = (await services.custom(job.service).edit({ model, images: [src.bytes], prompt })).images[0];
    } else {
      throw new ServiceError('NO_SERVICE', 'Choose an image service.', 400);
    }
    stopped();
    if (!picture && !printed) throw new ServiceError('NO_IMAGE', 'The service answered without a picture.', 502);

    // Darkroom fixes come back at exactly the source's pixel size and format.
    let bytes = printed ? printed.bytes : picture.bytes;
    let ext = printed ? printed.ext : picture.mime === 'image/jpeg' ? '.jpg' : picture.mime === 'image/webp' ? '.webp' : '.png';
    let serviceSize = printed ? printed.serviceSize : ''; let savedSize = printed ? printed.savedSize : '';
    // Fixes come back at exactly the source's pixel size; raw and TIFF sources as 16-bit TIFF,
    // in the source's colour profile. Upscales keep their new size. A cut-out stays PNG (transparency).
    if (!printed && (TOOLS[tool].sameSize || tool === 'upscale')) {
      const m = await finishPicture({ bytes: picture.bytes, sourcePath, fit: tool === 'upscale' ? 'none' : 'match' });
      bytes = m.bytes; ext = m.ext; serviceSize = m.serviceSize; savedSize = m.savedSize;
    }
    stopped();
    const dir = path.join(RETOUCH_DIR, photo.id);
    await fsp.mkdir(dir, { recursive: true });
    const base = path.basename(photo.filename, path.extname(photo.filename));
    const suffix = tool === 'upscale' ? `upscaled-${input.scale}x` : tool === 'print' ? `print-${input.printSize}` : TOOLS[tool].suffix;
    let out = path.join(dir, `${base}-${suffix}${ext}`);
    for (let n = 2; fs.existsSync(out); n++) out = path.join(dir, `${base}-${suffix}-${n}${ext}`);
    await fsp.writeFile(out, bytes);
    if (!savedSize) { const s = await pixelSize(out); savedSize = `${s.width}×${s.height}`; }
    const file = await linkFile(out);
    const id = newId();
    transaction(() => {
      db.prepare(`INSERT INTO retouch_versions (id, photo_id, parent_id, file_id, path, tool, service, model, note, prompt, cost_usd, service_size, saved_size, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, photo.id, input.parentId, file.id, out, tool, job.service, model, note, prompt, costUsd, serviceSize, savedSize, now());
      db.prepare('UPDATE retouch_photos SET updated_at = ? WHERE id = ?').run(now(), photo.id);
    });
    return { id };
  } finally {
    for (const t of temp) await t.cleanup().catch(() => {});
  }
}

// ---------------------------------------------------------------- routes
export const retouchApi = express.Router();
retouchApi.use(express.json({ limit: '40mb' }));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  if (err instanceof ServiceError || err.status) return res.status(err.status || 500).json({ error: err.message, code: err.code });
  next(err);
});

retouchApi.get('/retouch/photos', (req, res) => {
  res.json(db.prepare('SELECT * FROM retouch_photos ORDER BY updated_at DESC').all().map((r) => hydratePhoto(r)));
});

// Adds photos already linked from Finder (POST /api/files/pick). Originals stay where they are.
retouchApi.post('/retouch/photos', (req, res) => {
  const ids = Array.isArray(req.body?.fileIds) ? req.body.fileIds : [];
  const added = [];
  for (const fid of ids) {
    const f = db.prepare('SELECT * FROM files WHERE id = ?').get(fid);
    if (!f || !f.path) return res.status(400).json({ error: 'Choose photos from Finder: Retouch needs the original file, not a copy.' });
    const id = newId(); const t = now();
    db.prepare('INSERT INTO retouch_photos (id, file_id, path, filename, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, f.id, f.path, f.filename, f.filename.replace(/\.[^.]+$/, ''), t, t);
    added.push(getPhoto(id));
  }
  res.json(added);
});

retouchApi.get('/retouch/photos/:id', (req, res) => {
  const p = getPhoto(req.params.id);
  if (!p) return res.status(404).json({ error: 'That photo is no longer in Retouch.' });
  res.json(p);
});

retouchApi.patch('/retouch/photos/:id', (req, res) => {
  const p = getPhoto(req.params.id);
  if (!p) return res.status(404).json({ error: 'That photo is no longer in Retouch.' });
  const title = text(req.body?.title, 200);
  if (title) db.prepare('UPDATE retouch_photos SET title = ?, updated_at = ? WHERE id = ?').run(title, now(), p.id);
  res.json(getPhoto(p.id));
});

// Takes a photo out of Retouch. The original is never touched; Director's own fixed versions are
// deleted, but copies already saved next to the original stay.
retouchApi.delete('/retouch/photos/:id', (req, res) => {
  const r = db.prepare('SELECT * FROM retouch_photos WHERE id = ?').get(req.params.id);
  if (!r) return res.json({ ok: true });
  const versions = db.prepare('SELECT * FROM retouch_versions WHERE photo_id = ?').all(r.id);
  db.prepare('DELETE FROM retouch_photos WHERE id = ?').run(r.id);
  for (const v of versions) removeVersionFiles(v);
  fs.rmSync(path.join(RETOUCH_DIR, r.id), { recursive: true, force: true });
  res.json({ ok: true });
});

retouchApi.delete('/retouch/versions/:id', (req, res) => {
  const v = db.prepare('SELECT * FROM retouch_versions WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'That version no longer exists.' });
  // Versions made from this one keep their file; they now point at the original.
  db.prepare('UPDATE retouch_versions SET parent_id = ? WHERE parent_id = ?').run(v.parent_id, v.id);
  db.prepare('DELETE FROM retouch_versions WHERE id = ?').run(v.id);
  removeVersionFiles(v);
  res.json(getPhoto(v.photo_id));
});

// Saves a copy next to the original, e.g. "IMG_0042-sharpened.jpg". Never overwrites anything.
retouchApi.post('/retouch/versions/:id/save', wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM retouch_versions WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'That version no longer exists.' });
  const photo = db.prepare('SELECT * FROM retouch_photos WHERE id = ?').get(v.photo_id);
  const dir = path.dirname(photo.return_path || photo.path);
  if (!fs.existsSync(dir)) return res.status(404).json({ error: `The original's folder is not available: ${dir}` });
  let out = path.join(dir, path.basename(v.path));
  const ext = path.extname(out); const stem = out.slice(0, -ext.length);
  for (let n = 2; fs.existsSync(out); n++) out = `${stem}-${n}${ext}`;
  await fsp.copyFile(v.path, out, fs.constants.COPYFILE_EXCL);
  db.prepare('UPDATE retouch_versions SET saved_to = ? WHERE id = ?').run(out, v.id);
  res.json(getPhoto(v.photo_id));
}));

// Opened from another app (Lightroom: Photo → Edit In → Director). The file is linked where it is;
// opening the same file again goes back to the same photo.
const OPENABLE = /\.(tiff?|jpe?g|png|heic|heif|nef|nrw|cr2|cr3|crw|arw|srf|sr2|raf|orf|rw2|pef|dng|3fr|iiq|erf|mos|mrw|x3f|srw|rwl)$/i;
retouchApi.post('/retouch/open', wrap(async (req, res) => {
  const p = path.resolve(String(req.body?.path || ''));
  if (!OPENABLE.test(p) || !fs.existsSync(p)) return res.status(400).json({ error: `Director cannot open ${path.basename(p) || 'that file'}.` });
  const known = db.prepare('SELECT id FROM retouch_photos WHERE return_path = ? ORDER BY updated_at DESC').get(p);
  if (known) return res.json({ id: known.id, existing: true });
  const f = await linkFile(p);
  const id = newId(); const t = now();
  db.prepare('INSERT INTO retouch_photos (id, file_id, path, filename, title, return_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, f.id, p, f.filename, f.filename.replace(/\.[^.]+$/, ''), p, t, t);
  res.json({ id, existing: false });
}));

// Send back: the chosen version replaces the file the other app gave Director, so Lightroom shows the
// fix in place of its "-Edit" TIFF. The first time, Director keeps that file as it was, and the photo's
// Original points to the kept copy. The replacement is written beside the file and swapped in at once.
retouchApi.post('/retouch/versions/:id/return', wrap(async (req, res) => {
  const v = db.prepare('SELECT * FROM retouch_versions WHERE id = ?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'That version no longer exists.' });
  const photo = db.prepare('SELECT * FROM retouch_photos WHERE id = ?').get(v.photo_id);
  const target = photo.return_path;
  if (!target) return res.status(400).json({ error: 'This photo was not opened from Lightroom.' });
  if (!fs.existsSync(v.path)) return res.status(404).json({ error: 'This version\'s file is missing.' });
  if (!fs.existsSync(path.dirname(target))) return res.status(404).json({ error: `Lightroom's folder is not available: ${path.dirname(target)}` });
  const kind = (x) => ({ '.tiff': '.tif', '.jpeg': '.jpg' }[path.extname(x).toLowerCase()] || path.extname(x).toLowerCase());
  if (kind(v.path) !== kind(target)) return res.status(400).json({ error: `Lightroom gave Director a ${kind(target).slice(1).toUpperCase()}; this version is a ${kind(v.path).slice(1).toUpperCase()} (a cut-out stays PNG). Choose another version.` });
  if (!photo.returned_at && photo.path === target && fs.existsSync(target)) {
    const dir = path.join(RETOUCH_DIR, photo.id);
    await fsp.mkdir(dir, { recursive: true });
    const ext = path.extname(target);
    let keep = path.join(dir, `${path.basename(target, ext)}-as-received${ext}`);
    for (let n = 2; fs.existsSync(keep); n++) keep = path.join(dir, `${path.basename(target, ext)}-as-received-${n}${ext}`);
    await fsp.copyFile(target, keep, fs.constants.COPYFILE_EXCL);
    const kept = await linkFile(keep);
    db.prepare('UPDATE retouch_photos SET file_id = ?, path = ? WHERE id = ?').run(kept.id, keep, photo.id);
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.director-${crypto.randomBytes(4).toString('hex')}`);
  await fsp.copyFile(v.path, tmp);
  await fsp.rename(tmp, target);
  db.prepare('UPDATE retouch_versions SET saved_to = ? WHERE id = ?').run(target, v.id);
  db.prepare('UPDATE retouch_photos SET returned_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), photo.id);
  res.json(getPhoto(photo.id));
}));

retouchApi.post('/retouch/reveal', wrap(async (req, res) => {
  const p = String(req.body?.path || '');
  const known = db.prepare('SELECT 1 FROM retouch_photos WHERE path = ? UNION SELECT 1 FROM retouch_versions WHERE path = ? OR saved_to = ?').get(p, p, p);
  if (!known || !fs.existsSync(p)) return res.status(404).json({ error: 'That file is not available.' });
  await run('open', ['-R', p]);
  res.json({ ok: true });
}));

// Ask Director: the local vision model looks at the photo and says which fixes it needs.
const ADVICE_TOOLS = {
  refocus: 'slightly soft focus or a small focus miss (free, on this Mac, never changes faces)',
  sharpen: 'clearly blurred: lens blur, missed focus or camera shake too strong for refocus',
  denoise: 'visible digital noise (high ISO), blotchy shadows',
  dust: 'dust, hairs or scratches from a film or print scan',
  spots: 'sensor dust spots: soft dark blobs in skies or plain areas',
  fringe: 'purple or green fringes on high-contrast edges',
  tones: 'blown highlights or blocked shadows that hide detail',
  straighten: 'tilted horizon or leaning verticals',
  restore: 'an old, faded, cracked or stained photograph',
  fix: 'any other specific problem (say exactly what to fix in "note")',
  print: 'too few pixels for a large print',
};
retouchApi.post('/retouch/photos/:id/advise', wrap(async (req, res) => {
  const p = getPhoto(req.params.id);
  if (!p) return res.status(404).json({ error: 'That photo is no longer in Retouch.' });
  const v = req.body?.versionId ? p.versions.find((x) => x.id === req.body.versionId) : null;
  const fileId = v ? v.fileId : p.fileId;
  let pixels = '';
  try { const s = await pixelSize(v ? v.path : p.path); pixels = `${s.width}×${s.height} pixels`; } catch { /* unknown */ }
  const settings = getSettings();
  const schema = {
    type: 'object', additionalProperties: false, required: ['summary', 'suggestions'],
    properties: {
      summary: { type: 'string' },
      suggestions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['tool', 'reason', 'note'], properties: { tool: { type: 'string', enum: Object.keys(ADVICE_TOOLS) }, reason: { type: 'string' }, note: { type: 'string' } } } },
    },
  };
  const system = [
    'You are a careful photo retoucher in a darkroom. You look at a finished photograph and say only what is technically wrong with it and needs fixing. You never suggest changing its content, style, colour grade or composition.',
    'Choose only from these tools, and only when the problem is clearly visible:',
    ...Object.entries(ADVICE_TOOLS).map(([k, d]) => `- ${k}: ${d}`),
    'Most good photographs need no more than one or two fixes; if nothing needs fixing, return no suggestions.',
    'Reply with JSON only: {"summary": one or two plain sentences, "suggestions": [{"tool": one of the tools, "reason": where you see the problem, in one sentence, "note": for "fix" the exact instruction, otherwise a short optional detail or ""}]}. Order them by importance, at most five.',
  ].join('\n');
  try {
    const model = await resolveModel(settings.endpoint, settings.visionModel);
    const { text } = await completeJson({
      settings, model, schema, kind: 'retouch-advice', sourceIds: [fileId],
      messages: [{ role: 'system', content: system }, { role: 'user', content: [{ type: 'text', text: `What needs fixing in this photograph${pixels ? ` (the file is ${pixels})` : ''}?` }, imagePart(fileId)] }],
    });
    const json = JSON.parse((String(text).match(/\{[\s\S]*\}/) || ['{}'])[0]);
    const suggestions = (Array.isArray(json.suggestions) ? json.suggestions : [])
      .filter((s) => s && ADVICE_TOOLS[s.tool]).slice(0, 5)
      .map((s) => ({ tool: s.tool, reason: String(s.reason || '').trim(), note: String(s.note || '').trim() }));
    res.json({ model, summary: String(json.summary || '').trim(), suggestions });
  } catch (e) {
    res.status(502).json({ error: e instanceof SyntaxError ? 'The model did not answer in the expected form. Try again.' : friendlyError(e) });
  }
}));

retouchApi.get('/retouch/refocus', (req, res) => res.json(refocusStatus()));
retouchApi.post('/retouch/refocus/setup', (req, res) => res.json(startRefocusSetup()));

retouchApi.get('/retouch/print-sizes', (req, res) => res.json(Object.entries(PRINT_SIZES).map(([id, s]) => ({ id, label: s.label, pixels: Math.round(s.inches * PPI) }))));

// Full-size picture for zooming in. Browsers show JPEG, PNG and WebP as they are; anything else
// (NEF and other raw files, TIFF, HEIC) is rendered once at full size to a JPEG kept beside the
// previews. Two requests for the same file share one conversion.
const WEB_SHOWABLE = /\.(jpe?g|png|webp|gif)$/i;
const rendering = new Map();
retouchApi.get('/retouch/full/:fileId', wrap(async (req, res) => {
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.fileId);
  if (!row || !row.path || !fs.existsSync(row.path)) return res.status(404).json({ error: 'That file is not available.' });
  let file = row.path; let type = row.mime;
  if (!WEB_SHOWABLE.test(row.path)) {
    file = fullOf(row.id); type = 'image/jpeg';
    if (!fs.existsSync(file)) {
      if (!rendering.has(row.id)) {
        const tmp = `${file}.tmp.jpg`;
        rendering.set(row.id, run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', row.path, '--out', tmp], { timeout: 180000 })
          .then(() => fsp.rename(tmp, file))
          .finally(() => rendering.delete(row.id)));
      }
      await rendering.get(row.id);
    }
  }
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  fs.createReadStream(file).on('error', () => res.status(404).end()).pipe(res);
}));

retouchApi.get('/retouch/services', wrap(async (req, res) => res.json(await services.list())));
retouchApi.get('/retouch/settings', (req, res) => res.json(services.status()));
retouchApi.patch('/retouch/settings', wrap(async (req, res) => res.json(await services.update(req.body || {}))));
retouchApi.post('/retouch/settings/import-mise', wrap(async (req, res) => res.json(await services.importMise())));

retouchApi.get('/retouch/jobs', (req, res) => {
  res.json([...jobs.values()].filter((j) => !req.query.photoId || j.photoId === req.query.photoId).map(publicJob));
});
retouchApi.post('/retouch/jobs', wrap(async (req, res) => res.json(publicJob(startJob(req.body || {})))));
retouchApi.post('/retouch/jobs/:id/cancel', (req, res) => {
  const j = jobs.get(req.params.id);
  if (j && j.status === 'running') j.abort.abort();
  res.json({ ok: !!j });
});
