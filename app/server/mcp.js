// Director's agent connection: a Model Context Protocol server over Streamable HTTP (JSON responses, stateless).
// Agents authenticate with a per-agent token from Settings → Contact Sheets. They can read, look and submit reviews;
// they cannot approve, move, copy or delete anything.
import express from 'express';
import path from 'node:path';
import { db } from './db.js';
import {
  agentForToken, getSheet, getSheetRow, sheetSummary, shopContext, listCollections, photoHistory, saveReview, saveCheck,
  agentImage, selectsImage, fileKey, VERDICTS, PRINT_SIZES,
} from './sheets.js';

const SERVER_INFO = { name: 'director', title: 'Director', version: '1.0.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_IMAGES = 6;

const INSTRUCTIONS = `Director holds contact sheets: photographs being considered for a shop collection of fine-art prints.
Workflow for a review:
1. get_shop_context — the shop's brief, house rules and every collection's current Selects.
2. list_contact_sheets, then get_contact_sheet for the sheet you are asked to review (its brief and photo list).
3. view_photos to look at every photo (up to ${MAX_IMAGES} per call). Use view_collection_selects to compare against what is already in the collection, and get_photo_history for earlier advice on a photo.
4. submit_review once, with a verdict for every photo on the sheet.
Photos marked for a re-check were edited after an earlier review: look at them again and use submit_recheck.
You cannot approve sheets or move files; the photographer does that in Director.`;

const text = (t) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }] });
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });

function sheetForAgent(id) {
  const s = getSheet(id);
  if (!s) return null;
  return {
    sheet_id: s.id, title: s.title, collection: s.collection, status: s.status, brief: s.brief || '(no sheet brief — use the shop brief)',
    photos: s.images.map((i) => ({
      image_id: i.id, filename: i.filename,
      recheck_requested: i.recheck, recheck_note: i.recheck ? i.recheckNote : undefined,
      earlier_notes: db.prepare('SELECT COUNT(*) n FROM photo_history WHERE file_key = ?').get(i.fileKey).n,
      unavailable: i.missing || undefined,
    })),
    previous_reviews: s.reviews.map((r) => ({ agent: r.agent, model: r.model, date: r.createdAt.slice(0, 10), summary: r.summary })),
  };
}

const TOOLS = [
  {
    name: 'get_shop_context',
    title: 'Shop context',
    description: 'The shop brief, house rules (editions, papers, curation principles) and each collection with the filenames already in its Selects. Read this before reviewing.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: () => {
      const { brief, context } = shopContext();
      const collections = listCollections().map((c) => ({ name: c.name, selects: c.selects }));
      return text({ shop_brief: brief, house_rules: context || '(no shop context file set in Director)', collections });
    },
  },
  {
    name: 'list_contact_sheets',
    title: 'List contact sheets',
    description: 'Contact sheets in Director with their status: open (not reviewed), reviewed, approved. Also shows photos waiting for a re-check.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'reviewed', 'approved', 'all'], description: 'Filter by status. Default: all.' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ status = 'all' }) => {
      const rows = db.prepare('SELECT * FROM sheets ORDER BY updated_at DESC').all().map(sheetSummary)
        .filter((s) => status === 'all' || s.status === status)
        .map((s) => ({ sheet_id: s.id, title: s.title, collection: s.collection, status: s.status, photos: s.photoCount, reviews: s.reviewCount, rechecks_waiting: s.recheckCount }));
      return text(rows.length ? rows : 'No contact sheets match.');
    },
  },
  {
    name: 'get_contact_sheet',
    title: 'Get contact sheet',
    description: 'One contact sheet: its collection, brief, every photo (image_id, filename, re-check requests, how many earlier notes exist) and earlier review summaries.',
    inputSchema: { type: 'object', properties: { sheet_id: { type: 'string' } }, required: ['sheet_id'], additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ sheet_id }) => {
      const s = sheetForAgent(sheet_id);
      return s ? text(s) : fail('Contact sheet not found. Use list_contact_sheets.');
    },
  },
  {
    name: 'view_photos',
    title: 'View photos',
    description: `Look at photos from a contact sheet (about 1600 px on the long edge), up to ${MAX_IMAGES} per call.`,
    inputSchema: {
      type: 'object',
      properties: { sheet_id: { type: 'string' }, image_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_IMAGES } },
      required: ['sheet_id', 'image_ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: async ({ sheet_id, image_ids = [] }) => {
      if (!getSheetRow(sheet_id)) return fail('Contact sheet not found.');
      if (!image_ids.length || image_ids.length > MAX_IMAGES) return fail(`Ask for 1 to ${MAX_IMAGES} photos per call.`);
      const content = [];
      for (const id of image_ids) {
        const img = db.prepare('SELECT * FROM sheet_images WHERE id = ? AND sheet_id = ?').get(id, sheet_id);
        if (!img) { content.push({ type: 'text', text: `${id}: not on this sheet.` }); continue; }
        try {
          const buf = await agentImage(img.file_id, img.path);
          content.push({ type: 'text', text: `image_id ${img.id} · ${img.filename}` });
          content.push({ type: 'image', data: buf.toString('base64'), mimeType: 'image/jpeg' });
        } catch {
          content.push({ type: 'text', text: `${img.filename}: could not be read.` });
        }
      }
      return { content };
    },
  },
  {
    name: 'view_collection_selects',
    title: 'View collection Selects',
    description: `Look at photos already in a collection's Selects folder, to judge fit and avoid near-duplicates. Up to ${MAX_IMAGES} per call; pass filenames from get_shop_context, or offset to page through.`,
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string' },
        filenames: { type: 'array', items: { type: 'string' }, maxItems: MAX_IMAGES },
        offset: { type: 'integer', minimum: 0, description: 'Start position when filenames is not given.' },
      },
      required: ['collection'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    run: async ({ collection, filenames, offset = 0 }) => {
      const col = listCollections().find((c) => c.name.toLowerCase() === String(collection).toLowerCase());
      if (!col) return fail(`Unknown collection. Known: ${listCollections().map((c) => c.name).join(', ')}`);
      const names = filenames?.length ? filenames.slice(0, MAX_IMAGES) : col.selects.slice(offset, offset + MAX_IMAGES);
      const content = [{ type: 'text', text: `${col.name} Selects: showing ${names.length} of ${col.selects.length}.` }];
      for (const n of names) {
        if (!col.selects.includes(n)) { content.push({ type: 'text', text: `${n}: not in Selects.` }); continue; }
        try {
          const buf = await selectsImage(path.join(col.path, 'Selects', n));
          content.push({ type: 'text', text: n });
          content.push({ type: 'image', data: buf.toString('base64'), mimeType: 'image/jpeg' });
        } catch {
          content.push({ type: 'text', text: `${n}: could not be read.` });
        }
      }
      return { content };
    },
  },
  {
    name: 'get_photo_history',
    title: 'Photo history',
    description: 'Everything on record for a photo: earlier advice imported from past chats, reviews and re-checks on other sheets, and the photographer\'s decisions. Pass an image_id or a filename.',
    inputSchema: { type: 'object', properties: { image_id: { type: 'string' }, filename: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
    run: ({ image_id, filename }) => {
      let key = filename ? fileKey(filename) : null;
      if (image_id) {
        const img = db.prepare('SELECT file_key FROM sheet_images WHERE id = ?').get(image_id);
        if (!img) return fail('Photo not found.');
        key = img.file_key;
      }
      if (!key) return fail('Pass an image_id or a filename.');
      const h = photoHistory(key);
      return text(h.length ? h : 'Nothing on record for this photo.');
    },
  },
  {
    name: 'submit_review',
    title: 'Submit review',
    description: 'Submit your review of a whole contact sheet. Every photo on the sheet needs exactly one entry. The photographer reads it in Director and makes the final decision.',
    inputSchema: {
      type: 'object',
      properties: {
        sheet_id: { type: 'string' },
        model: { type: 'string', description: 'The model you are running as, e.g. claude-opus-5-5.' },
        summary: { type: 'string', description: 'Two to five sentences: what the sheet offers the collection and your strongest picks.' },
        photos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              image_id: { type: 'string' },
              verdict: { type: 'string', enum: VERDICTS },
              reason: { type: 'string', description: 'One or two plain sentences on why.' },
              collection_fit: { type: 'string', description: 'How it sits with the collection and its current Selects; name any near-duplicate.' },
              fixes: { type: 'array', items: { type: 'string' }, description: 'Concrete fixes before printing, one per item.' },
              max_print_size: { type: 'string', enum: PRINT_SIZES },
              paper: { type: 'string', description: 'Paper suggestion, if relevant.' },
            },
            required: ['image_id', 'verdict', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['sheet_id', 'summary', 'photos'],
      additionalProperties: false,
    },
    run: ({ sheet_id, ...review }, agent) => {
      try {
        const r = saveReview(sheet_id, agent.name, review);
        const c = r.counts;
        return text(`Review saved: ${c.pick || 0} pick, ${c.maybe || 0} maybe, ${c.reject || 0} reject. The photographer will review it in Director.`);
      } catch (e) {
        return fail(e.message);
      }
    },
  },
  {
    name: 'submit_recheck',
    title: 'Submit re-check',
    description: 'After the photographer edits a photo and asks for a re-check: say whether the fixes landed and it is ready to print, or what still needs work.',
    inputSchema: {
      type: 'object',
      properties: {
        image_id: { type: 'string' },
        verdict: { type: 'string', enum: ['ready', 'needs_work'] },
        notes: { type: 'string', description: 'What you checked and what (if anything) still needs doing.' },
      },
      required: ['image_id', 'verdict', 'notes'],
      additionalProperties: false,
    },
    run: ({ image_id, ...check }, agent) => {
      try {
        saveCheck(image_id, agent.name, check);
        return text('Re-check saved.');
      } catch (e) {
        return fail(e.message);
      }
    },
  },
];

const toolList = TOOLS.map(({ run, ...t }) => t); // eslint-disable-line no-unused-vars

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handle(msg, agent) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid request');
  const isNotification = msg.id === undefined || msg.id === null;
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize': {
      const version = PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0];
      return rpcResult(msg.id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, { tools: toolList });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === p.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${p.name}`);
      try {
        return rpcResult(msg.id, await tool.run(p.arguments || {}, agent));
      } catch (e) {
        return rpcResult(msg.id, fail(`Director could not complete ${p.name}: ${e.message}`));
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+\.localhost)(:\d+)?$/i;

export const mcpRouter = express.Router();
mcpRouter.use(express.json({ limit: '2mb' }));

mcpRouter.post('/', async (req, res) => {
  // Browsers may only reach this from Director's own local origins (DNS-rebinding guard).
  const origin = req.get('origin');
  if (origin && !LOCAL_ORIGIN.test(origin)) return res.status(403).json(rpcError(null, -32000, 'Origin not allowed'));
  const auth = req.get('authorization') || '';
  const agent = agentForToken(auth.replace(/^Bearer\s+/i, '').trim());
  if (!agent) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return res.status(401).json(rpcError(null, -32001, 'Director needs an agent token. Create one in Settings → Contact Sheets.'));
  }
  const body = req.body;
  const batch = Array.isArray(body);
  const replies = [];
  for (const m of batch ? body : [body]) {
    const r = await handle(m, agent);
    if (r) replies.push(r);
  }
  if (!replies.length) return res.status(202).end();
  res.json(batch ? replies : replies[0]);
});

// Stateless server: no server-initiated stream and no sessions to end.
mcpRouter.get('/', (req, res) => res.status(405).set('Allow', 'POST').end());
mcpRouter.delete('/', (req, res) => res.status(405).set('Allow', 'POST').end());
