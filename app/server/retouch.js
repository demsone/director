// Retouch: a darkroom for fixing a photograph with AI image services (ported from MISE Studio's
// "This picture" tools). It never regenerates a scene: every fix keeps the photograph and changes
// only what was asked. Originals are linked in place and never changed; each fix is a new version
// saved in Director's data folder, which can be saved next to the original (never overwriting).
//
// The fixes, prompts and image services live in the Retouch Engine, shared with the other apps.
import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import engine from './engine-client.cjs';
import { db, now, newId, DATA_DIR, FILES_DIR, transaction, getSettings } from './db.js';
import { resolveModel, imagePart, completeJson, friendlyError } from './llm.js';
import { linkFile } from './routes.js';

const run = promisify(execFile);
export const RETOUCH_DIR = path.join(DATA_DIR, 'retouch');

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
const MAX_JOBS_KEPT = 60;
const jobs = new Map();
const fail = (status, message) => Object.assign(new Error(message), { status });

function publicJob(j) {
  const { abort, ...rest } = j; // eslint-disable-line no-unused-vars
  return rest;
}

async function startJob(input) {
  const photo = getPhoto(input.photoId);
  if (!photo) throw fail(404, 'That photo is no longer in Retouch.');
  const source = input.versionId ? photo.versions.find((v) => v.id === input.versionId) : null;
  if (input.versionId && !source) throw fail(404, 'That version no longer exists.');
  const sourcePath = source ? source.path : photo.path;
  if (!fs.existsSync(sourcePath)) throw fail(404, `The ${source ? 'version' : 'original'} file is missing: ${sourcePath}`);
  const { tool, note, service, model, scale, printSize, blur, strength, mask } = input;
  const remote = await engine.startJob(
    { tool, note, service, model, scale, printSize, blur, strength },
    { source: { path: sourcePath, name: path.basename(sourcePath) }, mask },
  );
  const job = {
    id: newId(), photoId: photo.id, tool: remote.tool, service: remote.service, model: model || '', status: 'running',
    label: remote.label, startedAt: now(), finishedAt: null, error: null, versionId: null, abort: new AbortController(),
  };
  jobs.set(job.id, job);
  // Keep the list short: drop the oldest finished jobs.
  const finished = [...jobs.values()].filter((j) => j.status !== 'running');
  for (const j of finished.slice(0, Math.max(0, jobs.size - MAX_JOBS_KEPT))) jobs.delete(j.id);
  engine.finishJob(remote.id, { signal: job.abort.signal, onProgress: (r) => { job.label = r.label; job.service = r.service; } })
    .then(({ job: done, bytes }) => addVersion(photo, source ? source.id : null, bytes, done.result))
    .then((id) => { job.status = 'done'; job.versionId = id; })
    .catch((err) => {
      job.status = job.abort.signal.aborted ? 'cancelled' : 'failed';
      job.error = { code: err.code || 'FAILED', message: err.message || String(err) };
      if (job.status === 'failed') console.error(`[retouch] ${job.label} failed: ${err.message}`);
    })
    .finally(() => { job.finishedAt = now(); });
  return job;
}

async function addVersion(photo, parentId, bytes, r) {
  const dir = path.join(RETOUCH_DIR, photo.id);
  await fsp.mkdir(dir, { recursive: true });
  const base = path.basename(photo.filename, path.extname(photo.filename));
  let out = path.join(dir, `${base}-${r.suffix}${r.ext}`);
  for (let n = 2; fs.existsSync(out); n++) out = path.join(dir, `${base}-${r.suffix}-${n}${r.ext}`);
  await fsp.writeFile(out, bytes);
  const file = await linkFile(out);
  const id = newId();
  transaction(() => {
    db.prepare(`INSERT INTO retouch_versions (id, photo_id, parent_id, file_id, path, tool, service, model, note, prompt, cost_usd, service_size, saved_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, photo.id, parentId, file.id, out, r.tool, r.service, r.model, r.note, r.prompt, r.costUsd, r.serviceSize, r.savedSize, now());
    db.prepare('UPDATE retouch_photos SET updated_at = ? WHERE id = ?').run(now(), photo.id);
  });
  return id;
}

// ---------------------------------------------------------------- routes
export const retouchApi = express.Router();
retouchApi.use(express.json({ limit: '40mb' }));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  if (err.status) return res.status(err.status || 500).json({ error: err.message, code: err.code });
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
  try {
    const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', v ? v.path : p.path]);
    const [width, height] = ['pixelWidth', 'pixelHeight'].map((k) => new RegExp(`${k}: (\\d+)`).exec(stdout)?.[1]);
    if (width && height) pixels = `${width}×${height} pixels`;
  } catch { /* unknown */ }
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

retouchApi.get('/retouch/refocus', wrap(async (req, res) => res.json(await engine.get('/refocus'))));
retouchApi.post('/retouch/refocus/setup', wrap(async (req, res) => res.json(await engine.post('/refocus/setup'))));

retouchApi.get('/retouch/print-sizes', wrap(async (req, res) => res.json((await engine.get('/tools')).printSizes)));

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

const settings = (status) => ({ ...status, miseAvailable: status.available.mise });
retouchApi.get('/retouch/services', wrap(async (req, res) => res.json(await engine.get('/services'))));
retouchApi.get('/retouch/settings', wrap(async (req, res) => res.json(settings(await engine.get('/settings')))));
retouchApi.patch('/retouch/settings', wrap(async (req, res) => res.json(settings(await engine.patch('/settings', req.body || {})))));
retouchApi.post('/retouch/settings/import-mise', wrap(async (req, res) => res.json(settings(await engine.post('/settings/import', { from: 'mise' })))));

retouchApi.get('/retouch/jobs', (req, res) => {
  res.json([...jobs.values()].filter((j) => !req.query.photoId || j.photoId === req.query.photoId).map(publicJob));
});
retouchApi.post('/retouch/jobs', wrap(async (req, res) => res.json(publicJob(await startJob(req.body || {})))));
retouchApi.post('/retouch/jobs/:id/cancel', (req, res) => {
  const j = jobs.get(req.params.id);
  if (j && j.status === 'running') j.abort.abort();
  res.json({ ok: !!j });
});
