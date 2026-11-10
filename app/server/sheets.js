// Contact sheets: photos for a shop collection, reviewed by agents (over MCP) and approved by the photographer.
// Originals are linked in place; Director never moves or deletes them. Approval may copy picks into Selects.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db, now, newId, FILES_DIR, getSettings, transaction } from './db.js';
import { linkFile } from './routes.js';

const run = promisify(execFile);

db.exec(`
CREATE TABLE IF NOT EXISTS sheets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  collection TEXT NOT NULL,
  collection_path TEXT NOT NULL,
  folder_path TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sheet_images (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES files(id),
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  file_key TEXT NOT NULL,
  position INTEGER NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  recheck INTEGER NOT NULL DEFAULT 0,
  recheck_note TEXT NOT NULL DEFAULT '',
  copied_to TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sheet_images_sheet ON sheet_images(sheet_id, position);
CREATE INDEX IF NOT EXISTS sheet_images_key ON sheet_images(file_key);
CREATE TABLE IF NOT EXISTS sheet_reviews (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_picks (
  review_id TEXT NOT NULL REFERENCES sheet_reviews(id) ON DELETE CASCADE,
  image_id TEXT NOT NULL REFERENCES sheet_images(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  collection_fit TEXT NOT NULL DEFAULT '',
  fixes TEXT NOT NULL DEFAULT '[]',
  max_print_size TEXT NOT NULL DEFAULT '',
  paper TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (review_id, image_id)
);
CREATE TABLE IF NOT EXISTS image_checks (
  id TEXT PRIMARY KEY,
  image_id TEXT NOT NULL REFERENCES sheet_images(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  verdict TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS photo_history (
  id TEXT PRIMARY KEY,
  file_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  collection TEXT,
  title TEXT,
  verdict TEXT,
  kind TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS photo_history_key ON photo_history(file_key);
CREATE TABLE IF NOT EXISTS agent_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
`);

export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.tif', '.tiff', '.png', '.heic', '.heif', '.webp']);
export const VERDICTS = ['pick', 'maybe', 'reject'];
export const PRINT_SIZES = ['8x10', '11x14', 'A3', 'A2'];
const DECISIONS = ['pending', 'selected', 'declined'];

/** Same photo across renames and exports: lower-case base name, no extension, no Lightroom "-Edit" suffix. */
export function fileKey(name) {
  return path.basename(String(name)).toLowerCase().replace(/_/g, '.')
    .replace(/\.(jpe?g|png|tiff?|heic|heif|webp)$/, '')
    .replace(/-?edit(-?\d+)?$/, '');
}

const safeJson = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };

// ---------- shop ----------
export function shopFolder() {
  const f = String(getSettings().shopFolder || '').trim();
  return f && fs.existsSync(path.join(f, 'Collections')) ? f : null;
}

export function listCollections() {
  const root = shopFolder();
  if (!root) return [];
  const dir = path.join(root, 'Collections');
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
    .filter((d) => fs.existsSync(path.join(dir, d.name, 'Selects')))
    .map((d) => {
      const p = path.join(dir, d.name);
      return { name: d.name, path: p, selects: listImages(path.join(p, 'Selects')).map((f) => path.basename(f)) };
    });
}

export function listImages(folder) {
  try {
    return fs.readdirSync(folder, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith('.') && IMAGE_EXT.has(path.extname(d.name).toLowerCase()))
      .map((d) => path.join(folder, d.name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch { return []; }
}

export function shopContext() {
  const s = getSettings();
  let context = '';
  const f = String(s.shopContextFile || '').trim();
  if (f) { try { context = fs.readFileSync(f, 'utf8'); } catch { /* missing file is reported as empty */ } }
  return { brief: s.shopBrief || '', context, contextFile: f || null };
}

// ---------- reading ----------
function mapImage(r) {
  return {
    id: r.id, fileId: r.file_id, filename: r.filename, path: r.path, fileKey: r.file_key, position: r.position,
    decision: r.decision, note: r.note, recheck: !!r.recheck, recheckNote: r.recheck_note, copiedTo: r.copied_to,
    missing: !fs.existsSync(r.path),
  };
}

function mapPick(r) {
  return {
    reviewId: r.review_id, imageId: r.image_id, verdict: r.verdict, reason: r.reason, collectionFit: r.collection_fit,
    fixes: safeJson(r.fixes, []), maxPrintSize: r.max_print_size, paper: r.paper,
  };
}

export function sheetSummary(r) {
  const c = db.prepare(`SELECT COUNT(*) n,
      SUM(decision = 'selected') sel, SUM(decision = 'declined') dec, SUM(recheck) rc
    FROM sheet_images WHERE sheet_id = ?`).get(r.id);
  const reviews = db.prepare('SELECT COUNT(*) n, MAX(created_at) last FROM sheet_reviews WHERE sheet_id = ?').get(r.id);
  const cover = db.prepare('SELECT file_id FROM sheet_images WHERE sheet_id = ? ORDER BY position LIMIT 1').get(r.id);
  return {
    id: r.id, title: r.title, collection: r.collection, collectionPath: r.collection_path, folderPath: r.folder_path,
    brief: r.brief, approvedAt: r.approved_at, createdAt: r.created_at, updatedAt: r.updated_at,
    status: r.approved_at ? 'approved' : reviews.n ? 'reviewed' : 'open',
    photoCount: c.n || 0, selectedCount: c.sel || 0, declinedCount: c.dec || 0, recheckCount: c.rc || 0,
    reviewCount: reviews.n || 0, lastReviewAt: reviews.last || null, coverFileId: cover?.file_id || null,
  };
}

export function getSheetRow(id) {
  return db.prepare('SELECT * FROM sheets WHERE id = ?').get(id) || null;
}

export function getSheet(id) {
  const r = getSheetRow(id);
  if (!r) return null;
  const out = sheetSummary(r);
  out.images = db.prepare('SELECT * FROM sheet_images WHERE sheet_id = ? ORDER BY position').all(id).map(mapImage);
  out.reviews = db.prepare('SELECT * FROM sheet_reviews WHERE sheet_id = ? ORDER BY created_at DESC').all(id).map((rv) => ({
    id: rv.id, agent: rv.agent, model: rv.model, summary: rv.summary, createdAt: rv.created_at,
    picks: db.prepare('SELECT * FROM review_picks WHERE review_id = ?').all(rv.id).map(mapPick),
  }));
  const checks = db.prepare(`SELECT c.* FROM image_checks c JOIN sheet_images i ON i.id = c.image_id WHERE i.sheet_id = ? ORDER BY c.created_at DESC`).all(id);
  out.checks = checks.map((c) => ({ id: c.id, imageId: c.image_id, agent: c.agent, verdict: c.verdict, notes: c.notes, createdAt: c.created_at }));
  return out;
}

/** Everything on record for a photo: imported chat notes, reviews and checks from every sheet, and decisions. */
export function photoHistory(key, { excludeSheet } = {}) {
  const imported = db.prepare('SELECT * FROM photo_history WHERE file_key = ? ORDER BY date').all(key).map((h) => ({
    type: 'note', source: h.source, date: h.date, kind: h.kind, title: h.title, verdict: h.verdict, text: h.text, collection: h.collection,
  }));
  const reviews = db.prepare(`SELECT p.*, r.agent, r.model, r.created_at, s.title sheet_title, s.id sheet_id
      FROM review_picks p JOIN sheet_reviews r ON r.id = p.review_id JOIN sheet_images i ON i.id = p.image_id JOIN sheets s ON s.id = i.sheet_id
      WHERE i.file_key = ? ${excludeSheet ? 'AND s.id <> ?' : ''} ORDER BY r.created_at`).all(...[key, excludeSheet].filter(Boolean))
    .map((p) => ({ type: 'review', source: `${p.agent}${p.model ? ` (${p.model})` : ''} · sheet “${p.sheet_title}”`, date: p.created_at.slice(0, 10), kind: 'review', verdict: p.verdict, text: [p.reason, p.collection_fit && `Fit: ${p.collection_fit}`].filter(Boolean).join('\n'), fixes: safeJson(p.fixes, []), maxPrintSize: p.max_print_size, paper: p.paper }));
  const checks = db.prepare(`SELECT c.*, s.title sheet_title FROM image_checks c JOIN sheet_images i ON i.id = c.image_id JOIN sheets s ON s.id = i.sheet_id
      WHERE i.file_key = ? ORDER BY c.created_at`).all(key)
    .map((c) => ({ type: 'check', source: `${c.agent} · sheet “${c.sheet_title}”`, date: c.created_at.slice(0, 10), kind: 're-check', verdict: c.verdict, text: c.notes }));
  const decisions = db.prepare(`SELECT i.decision, i.note, i.updated_at, s.title sheet_title FROM sheet_images i JOIN sheets s ON s.id = i.sheet_id
      WHERE i.file_key = ? AND i.decision <> 'pending' ${excludeSheet ? 'AND s.id <> ?' : ''}`).all(...[key, excludeSheet].filter(Boolean))
    .map((d) => ({ type: 'decision', source: `Your decision · sheet “${d.sheet_title}”`, date: d.updated_at.slice(0, 10), kind: 'decision', verdict: d.decision, text: d.note }));
  return [...imported, ...reviews, ...checks, ...decisions].sort((a, b) => a.date.localeCompare(b.date));
}

// ---------- writing ----------
export async function addPaths(sheetId, paths) {
  const sheet = getSheetRow(sheetId);
  const known = new Set(db.prepare('SELECT path FROM sheet_images WHERE sheet_id = ?').all(sheetId).map((r) => r.path));
  let pos = (db.prepare('SELECT MAX(position) m FROM sheet_images WHERE sheet_id = ?').get(sheetId).m ?? -1) + 1;
  const added = [];
  const failed = [];
  for (const p of paths) {
    if (known.has(p)) continue;
    try {
      const f = await linkFile(p);
      const t = now();
      const id = newId();
      db.prepare(`INSERT INTO sheet_images (id, sheet_id, file_id, path, filename, file_key, position, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, sheetId, f.id, p, path.basename(p), fileKey(p), pos++, t, t);
      known.add(p);
      added.push(id);
    } catch {
      failed.push(path.basename(p));
    }
  }
  if (added.length) db.prepare('UPDATE sheets SET updated_at = ? WHERE id = ?').run(now(), sheet.id);
  return { added: added.length, failed };
}

/** Validates and stores a full review of a sheet. Throws with a readable message on bad input. */
export function saveReview(sheetId, agent, { summary = '', model = '', photos = [] }) {
  const sheet = getSheetRow(sheetId);
  if (!sheet) throw new Error('Contact sheet not found.');
  if (sheet.approved_at) throw new Error('This contact sheet is already approved. Use submit_recheck for photos marked for a re-check.');
  const images = db.prepare('SELECT id, filename FROM sheet_images WHERE sheet_id = ?').all(sheetId);
  if (!images.length) throw new Error('This contact sheet has no photos yet.');
  const byId = new Map(images.map((i) => [i.id, i]));
  const seen = new Map();
  const problems = [];
  for (const p of Array.isArray(photos) ? photos : []) {
    const id = String(p?.image_id || '');
    if (!byId.has(id)) { problems.push(`Unknown image_id ${id || '(missing)'}.`); continue; }
    if (seen.has(id)) { problems.push(`${byId.get(id).filename} appears twice.`); continue; }
    const verdict = String(p.verdict || '').toLowerCase();
    if (!VERDICTS.includes(verdict)) { problems.push(`${byId.get(id).filename}: verdict must be pick, maybe or reject.`); continue; }
    if (!String(p.reason || '').trim()) { problems.push(`${byId.get(id).filename}: give a reason.`); continue; }
    const size = String(p.max_print_size || '').trim();
    if (size && !PRINT_SIZES.includes(size)) { problems.push(`${byId.get(id).filename}: max_print_size must be one of ${PRINT_SIZES.join(', ')}.`); continue; }
    seen.set(id, {
      verdict,
      reason: String(p.reason).trim(),
      fit: String(p.collection_fit || '').trim(),
      fixes: (Array.isArray(p.fixes) ? p.fixes : []).map((x) => String(x || '').trim()).filter(Boolean).map((text) => ({ text, done: false })),
      size,
      paper: String(p.paper || '').trim(),
    });
  }
  const missing = images.filter((i) => !seen.has(i.id));
  if (missing.length) problems.push(`Every photo needs a verdict. Missing: ${missing.map((i) => `${i.filename} (${i.id})`).join(', ')}.`);
  if (problems.length) throw new Error(problems.join('\n'));
  const id = newId();
  transaction(() => {
    db.prepare('INSERT INTO sheet_reviews (id, sheet_id, agent, model, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sheetId, agent, String(model || '').trim(), String(summary || '').trim(), now());
    const ins = db.prepare(`INSERT INTO review_picks (review_id, image_id, verdict, reason, collection_fit, fixes, max_print_size, paper)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [imageId, p] of seen) ins.run(id, imageId, p.verdict, p.reason, p.fit, JSON.stringify(p.fixes), p.size, p.paper);
    db.prepare('UPDATE sheets SET updated_at = ? WHERE id = ?').run(now(), sheetId);
  });
  const counts = [...seen.values()].reduce((a, p) => ({ ...a, [p.verdict]: (a[p.verdict] || 0) + 1 }), {});
  return { reviewId: id, counts };
}

export function saveCheck(imageId, agent, { verdict, notes }) {
  const img = db.prepare('SELECT * FROM sheet_images WHERE id = ?').get(imageId);
  if (!img) throw new Error('Photo not found.');
  const v = String(verdict || '').toLowerCase();
  if (!['ready', 'needs_work'].includes(v)) throw new Error('verdict must be ready or needs_work.');
  if (!String(notes || '').trim()) throw new Error('Add notes on what you checked.');
  const id = newId();
  transaction(() => {
    db.prepare('INSERT INTO image_checks (id, image_id, agent, verdict, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, imageId, agent, v, String(notes).trim(), now());
    db.prepare('UPDATE sheet_images SET recheck = 0, updated_at = ? WHERE id = ?').run(now(), imageId);
  });
  return { checkId: id };
}

/** A smaller JPEG for agents (about 1600 px), rendered once with sips and cached beside the preview. */
export async function agentImage(fileId, sourcePath) {
  const out = path.join(FILES_DIR, `${fileId}.agent.jpg`);
  if (!fs.existsSync(out)) {
    const preview = path.join(FILES_DIR, `${fileId}.preview.jpg`);
    const src = fs.existsSync(preview) ? preview : sourcePath;
    await run('sips', ['-Z', '1568', '-s', 'format', 'jpeg', '-s', 'formatOptions', '75', src, '--out', out]);
  }
  return fs.readFileSync(out);
}

/** Agent-size JPEG for a file in a collection's Selects folder (cached by path and modification time). */
export async function selectsImage(p) {
  const st = fs.statSync(p);
  const key = crypto.createHash('sha1').update(`${p}|${st.mtimeMs}`).digest('hex');
  const dir = path.join(FILES_DIR, 'selects');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${key}.jpg`);
  if (!fs.existsSync(out)) await run('sips', ['-Z', '1568', '-s', 'format', 'jpeg', '-s', 'formatOptions', '75', p, '--out', out]);
  return fs.readFileSync(out);
}

// ---------- agent tokens ----------
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

export function createToken(name) {
  const token = `dir_${crypto.randomBytes(24).toString('base64url')}`;
  const id = newId();
  db.prepare('INSERT INTO agent_tokens (id, name, token_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, hashToken(token), token.slice(0, 8), now());
  return { id, name, token };
}

export function agentForToken(token) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(hashToken(token));
  if (!row) return null;
  db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(now(), row.id);
  return { id: row.id, name: row.name };
}

// ---------- history import ----------
export function importHistory(entries) {
  const ins = db.prepare(`INSERT OR IGNORE INTO photo_history (id, file_key, filename, collection, title, verdict, kind, source, date, text, hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  transaction(() => {
    for (const photo of entries) {
      for (const e of photo.entries || []) {
        const text = String(e.text || '').trim();
        if (!photo.file || !text) continue;
        const hash = crypto.createHash('sha256').update([photo.file, e.source, e.date, e.kind, text].join('|')).digest('hex');
        const r = ins.run(newId(), fileKey(photo.file), photo.file, photo.collection || null, e.title || photo.title || null,
          e.verdict || null, e.kind || '', e.source || '', e.date || '', text, hash, now());
        added += Number(r.changes);
      }
    }
  });
  return { added };
}

// ---------- REST for the Director interface ----------
export const sheetsApi = express.Router();
sheetsApi.use(express.json({ limit: '5mb' }));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

sheetsApi.get('/shop', (req, res) => {
  const root = shopFolder();
  res.json({ folder: getSettings().shopFolder || '', ok: !!root, collections: listCollections(), ...shopContext() });
});

// Opens the native folder chooser (used for the shop folder and for a sheet's own folder).
sheetsApi.post('/folders/pick', wrap(async (req, res) => {
  if (process.platform !== 'darwin') return res.status(400).json({ error: 'Choosing from Finder is only available on macOS.' });
  const prompt = String(req.body?.prompt || 'Choose a folder for Director').replace(/"/g, '');
  const script = `tell application (path to frontmost application as text)\nset f to choose folder with prompt "${prompt}"\nend tell\nreturn POSIX path of f`;
  try {
    const { stdout } = await run('osascript', ['-e', script], { timeout: 10 * 60 * 1000 });
    res.json({ path: stdout.trim().replace(/\/$/, '') || null });
  } catch (e) {
    if (/-128|User canceled/i.test(String(e.stderr || e.message))) return res.json({ path: null });
    res.status(500).json({ error: 'Finder could not be opened.' });
  }
}));

sheetsApi.get('/sheets', (req, res) => {
  res.json(db.prepare('SELECT * FROM sheets ORDER BY updated_at DESC').all().map(sheetSummary));
});

const safeName = (s) => String(s).replace(/[/:\\]/g, '-').replace(/\s+/g, ' ').trim();

sheetsApi.post('/sheets', wrap(async (req, res) => {
  const { title, collection, folderPath } = req.body || {};
  const name = safeName(title || '');
  if (!name) return res.status(400).json({ error: 'A contact sheet needs a title.' });
  const col = listCollections().find((c) => c.name === collection);
  if (!col) return res.status(400).json({ error: 'Choose a collection. Set the shop folder in Settings → Contact Sheets first.' });
  const folder = folderPath ? String(folderPath) : path.join(col.path, 'Contact-Sheets', name);
  try { fs.mkdirSync(folder, { recursive: true }); } catch { return res.status(400).json({ error: `The folder could not be created: ${folder}` }); }
  const id = newId();
  const t = now();
  db.prepare('INSERT INTO sheets (id, title, collection, collection_path, folder_path, brief, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name, col.name, col.path, folder, String(req.body?.brief || ''), t, t);
  const scan = await addPaths(id, listImages(folder));
  res.json({ ...getSheet(id), scan });
}));

sheetsApi.get('/sheets/:id', (req, res) => {
  const s = getSheet(req.params.id);
  if (!s) return res.status(404).json({ error: 'Contact sheet not found.' });
  res.json(s);
});

sheetsApi.patch('/sheets/:id', (req, res) => {
  const r = getSheetRow(req.params.id);
  if (!r) return res.status(404).json({ error: 'Contact sheet not found.' });
  const title = req.body?.title !== undefined ? safeName(req.body.title) : r.title;
  if (!title) return res.status(400).json({ error: 'A contact sheet needs a title.' });
  const brief = req.body?.brief !== undefined ? String(req.body.brief) : r.brief;
  db.prepare('UPDATE sheets SET title = ?, brief = ?, updated_at = ? WHERE id = ?').run(title, brief, now(), r.id);
  res.json(getSheet(r.id));
});

// Removes the sheet from Director only. Photos on disk are never touched.
sheetsApi.delete('/sheets/:id', (req, res) => {
  db.prepare('DELETE FROM sheets WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

sheetsApi.post('/sheets/:id/scan', wrap(async (req, res) => {
  const r = getSheetRow(req.params.id);
  if (!r) return res.status(404).json({ error: 'Contact sheet not found.' });
  if (!fs.existsSync(r.folder_path)) return res.status(400).json({ error: `The sheet folder is not available: ${r.folder_path}` });
  const scan = await addPaths(r.id, listImages(r.folder_path));
  res.json({ ...getSheet(r.id), scan });
}));

sheetsApi.post('/sheets/:id/reveal', wrap(async (req, res) => {
  const r = getSheetRow(req.params.id);
  if (!r) return res.status(404).json({ error: 'Contact sheet not found.' });
  await run('open', [r.folder_path]).catch(() => {});
  res.json({ ok: true });
}));

sheetsApi.patch('/sheets/:id/images/:imageId', (req, res) => {
  const img = db.prepare('SELECT * FROM sheet_images WHERE id = ? AND sheet_id = ?').get(req.params.imageId, req.params.id);
  if (!img) return res.status(404).json({ error: 'Photo not found.' });
  const b = req.body || {};
  const decision = b.decision !== undefined ? String(b.decision) : img.decision;
  if (!DECISIONS.includes(decision)) return res.status(400).json({ error: 'Unknown decision.' });
  const note = b.note !== undefined ? String(b.note) : img.note;
  const recheck = b.recheck !== undefined ? (b.recheck ? 1 : 0) : img.recheck;
  const recheckNote = b.recheckNote !== undefined ? String(b.recheckNote) : img.recheck_note;
  db.prepare('UPDATE sheet_images SET decision = ?, note = ?, recheck = ?, recheck_note = ?, updated_at = ? WHERE id = ?')
    .run(decision, note, recheck, recheckNote, now(), img.id);
  db.prepare('UPDATE sheets SET updated_at = ? WHERE id = ?').run(now(), img.sheet_id);
  res.json(getSheet(img.sheet_id));
});

// Ticks a fix from a review on or off.
sheetsApi.patch('/reviews/:reviewId/picks/:imageId/fixes/:index', (req, res) => {
  const p = db.prepare('SELECT * FROM review_picks WHERE review_id = ? AND image_id = ?').get(req.params.reviewId, req.params.imageId);
  if (!p) return res.status(404).json({ error: 'Review not found.' });
  const fixes = safeJson(p.fixes, []);
  const i = Number(req.params.index);
  if (!fixes[i]) return res.status(404).json({ error: 'Fix not found.' });
  fixes[i].done = !!req.body?.done;
  db.prepare('UPDATE review_picks SET fixes = ? WHERE review_id = ? AND image_id = ?').run(JSON.stringify(fixes), p.review_id, p.image_id);
  const sheet = db.prepare('SELECT sheet_id FROM sheet_reviews WHERE id = ?').get(p.review_id);
  res.json(getSheet(sheet.sheet_id));
});

sheetsApi.get('/sheets/:id/images/:imageId/history', (req, res) => {
  const img = db.prepare('SELECT * FROM sheet_images WHERE id = ? AND sheet_id = ?').get(req.params.imageId, req.params.id);
  if (!img) return res.status(404).json({ error: 'Photo not found.' });
  res.json(photoHistory(img.file_key, { excludeSheet: img.sheet_id }));
});

/** Approves the selection. Optionally copies selected originals into the collection's Selects folder (never overwrites). */
sheetsApi.post('/sheets/:id/approve', wrap(async (req, res) => {
  const r = getSheetRow(req.params.id);
  if (!r) return res.status(404).json({ error: 'Contact sheet not found.' });
  const selected = db.prepare("SELECT * FROM sheet_images WHERE sheet_id = ? AND decision = 'selected' ORDER BY position").all(r.id);
  const copied = [];
  const skipped = [];
  if (req.body?.copyToSelects) {
    const dest = path.join(r.collection_path, 'Selects');
    if (!fs.existsSync(dest)) return res.status(400).json({ error: `The Selects folder is not available: ${dest}` });
    for (const img of selected) {
      if (img.copied_to && fs.existsSync(img.copied_to)) continue;
      const target = path.join(dest, img.filename);
      if (fs.existsSync(target)) { skipped.push(`${img.filename} (already in Selects)`); continue; }
      if (!fs.existsSync(img.path)) { skipped.push(`${img.filename} (original not found)`); continue; }
      try {
        fs.copyFileSync(img.path, target, fs.constants.COPYFILE_EXCL);
        if (fs.statSync(target).size !== fs.statSync(img.path).size) throw new Error('size mismatch');
        db.prepare('UPDATE sheet_images SET copied_to = ?, updated_at = ? WHERE id = ?').run(target, now(), img.id);
        copied.push(img.filename);
      } catch {
        skipped.push(`${img.filename} (copy failed)`);
      }
    }
  }
  db.prepare('UPDATE sheets SET approved_at = COALESCE(approved_at, ?), updated_at = ? WHERE id = ?').run(now(), now(), r.id);
  res.json({ ...getSheet(r.id), approval: { selected: selected.length, copied, skipped } });
}));

sheetsApi.post('/sheets/:id/reopen', (req, res) => {
  const r = getSheetRow(req.params.id);
  if (!r) return res.status(404).json({ error: 'Contact sheet not found.' });
  db.prepare('UPDATE sheets SET approved_at = NULL, updated_at = ? WHERE id = ?').run(now(), r.id);
  res.json(getSheet(r.id));
});

// ----- agent tokens -----
sheetsApi.get('/agents', (req, res) => {
  res.json(db.prepare('SELECT id, name, prefix, created_at, last_used_at FROM agent_tokens WHERE revoked_at IS NULL ORDER BY created_at').all()
    .map((t) => ({ id: t.id, name: t.name, prefix: t.prefix, createdAt: t.created_at, lastUsedAt: t.last_used_at })));
});

sheetsApi.post('/agents', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name the agent, for example Claude or Codex.' });
  res.json(createToken(name));
});

sheetsApi.delete('/agents/:id', (req, res) => {
  db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ?').run(now(), req.params.id);
  res.json({ ok: true });
});

// ----- review history import -----
sheetsApi.post('/history/import', (req, res) => {
  const file = String(req.body?.path || '').trim();
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return res.status(400).json({ error: 'That file could not be read as review history.' }); }
  if (!Array.isArray(data)) return res.status(400).json({ error: 'That file is not a review history export.' });
  res.json(importHistory(data));
});

sheetsApi.get('/history/count', (req, res) => {
  res.json({ notes: db.prepare('SELECT COUNT(*) n FROM photo_history').get().n, photos: db.prepare('SELECT COUNT(DISTINCT file_key) n FROM photo_history').get().n });
});
