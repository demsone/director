// ChatGPT through the Codex app on this Mac (Diego's ChatGPT plan, no API key). Director runs
// `codex exec` with the chosen model (Sol 5.6 or Astra 6.2) and reasoning effort; Codex's own
// image tool makes the picture and saves it under ~/.codex/generated_images/<thread>/, where Director
// collects it. Reference images are attached with --image. Codex runs read-only in an empty
// folder: it cannot change your photos.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ServiceError } from './venice.js';
// The two approved ChatGPT image profiles (same as MISE): Sol 5.6 High and Astra 6.2 Medium.
const CODEX_IMAGE_PROFILES = [
  { id: 'sol-high', name: 'Sol 5.6 High', model: 'gpt-5.6-sol', effort: 'high' },
  { id: 'astra-medium', name: 'Astra 6.2 Medium', model: 'gpt-6.2-astra', effort: 'medium' },
];

// The two approved ChatGPT image profiles (v1.03): Sol 5.6 High and Astra 6.2 Medium. The model
// fixes the effort, so a picture is always made with one of exactly these two.
export const CODEX_MODELS = CODEX_IMAGE_PROFILES.map(p => ({ id: p.model, name: p.name, effort: p.effort, profile: p.id }));
export const CODEX_EFFORTS = ['medium', 'high'];
export const effortFor = model => (CODEX_IMAGE_PROFILES.find(p => p.model === model) || CODEX_IMAGE_PROFILES[0]).effort;
const TIMEOUT_MS = 12 * 60 * 1000;

// Where the codex command is: a saved path, or the usual install places.
export async function findCodex(saved) {
  const home = os.homedir();
  const candidates = [saved, '/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(home, '.local/bin/codex')].filter(Boolean);
  try {
    const nvm = path.join(home, '.nvm/versions/node');
    for (const v of (await fs.readdir(nvm)).sort().reverse()) candidates.push(path.join(nvm, v, 'bin/codex'));
  } catch { /* no nvm */ }
  for (const c of candidates) {
    try { await fs.access(c, fs.constants.X_OK); return c; } catch { /* next */ }
  }
  return null;
}

function run(codexPath, args, { signal, cwd }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: `${path.dirname(codexPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}` };
    const proc = spawn(codexPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => proc.kill('SIGTERM'), TIMEOUT_MS);
    const abort = () => proc.kill('SIGTERM');
    signal?.addEventListener('abort', abort);
    proc.stdout.on('data', c => { out += c; });
    proc.stderr.on('data', c => { err += c; if (err.length > 20000) err = err.slice(-20000); });
    proc.on('error', e => { clearTimeout(timer); reject(new ServiceError('CODEX_MISSING', `Codex could not start (${e.message}). Check the Codex path in Settings → Image Services.`, 500)); });
    proc.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new ServiceError('CANCELLED', 'Stopped.', 499));
      resolve({ code, out, err });
    });
  });
}

export const events = out => out.split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
export function failure(ev, err) {
  const e = ev.find(x => x.type === 'error' || x.type === 'turn.failed');
  const msg = e?.message || e?.error?.message || (err.match(/ERROR[^\n]*/g) || []).filter(l => !/websocket|rmcp/.test(l)).pop() || 'Codex did not finish.';
  if (/sign in|login|auth|401/i.test(msg)) return new ServiceError('CODEX_SIGNED_OUT', 'Codex is not signed in to ChatGPT on this Mac. Open Codex and sign in, then try again.', 401);
  if (/usage limit|rate limit|quota/i.test(msg)) return new ServiceError('CODEX_LIMIT', `ChatGPT usage limit reached: ${msg}`, 429);
  return new ServiceError('CODEX_FAILED', `Codex: ${String(msg).slice(0, 300)}`, 502);
}

export function codexClient({ codexPath, codexHome = path.join(os.homedir(), '.codex') }) {
  if (!codexPath) throw new ServiceError('CODEX_MISSING', 'Codex was not found on this Mac. Install the Codex app (or CLI) and sign in, or set its path in Settings → Image Services.', 400);
  const base = (model, effort) => ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-m', model, '-c', `model_reasoning_effort="${CODEX_EFFORTS.includes(effort) ? effort : 'medium'}"`];
  const workdir = () => fs.mkdtemp(path.join(os.tmpdir(), 'director-codex-'));

  return {
    // One picture per run.
    async generate({ model, effort, prompt, images = [], signal }) {
      const cwd = await workdir();
      try {
        const refs = images.length ? `\nThe ${images.length === 1 ? 'attached image is' : `${images.length} attached images are`} the reference${images.length === 1 ? '' : 's'} (in order: ${images.map((_, i) => `image ${i + 1}`).join(', ')}). Edit or combine them as the prompt says; keep the photograph exactly as it is apart from the requested fix.` : '';
        const instruction = `Use your image generation tool to create exactly one image: a single photograph, never a grid, diptych, collage or several panels. Do not run shell commands, read or write files, or ask questions.${refs}\n\nPrompt:\n${prompt}\n\nWhen the image is made, reply only: DONE`;
        // The prompt goes before the images: `--image` takes every value that follows it.
        const args = [...base(model, effort), instruction, ...images.flatMap(p => ['-i', p])];
        const { out, err } = await run(codexPath, args, { signal, cwd });
        const ev = events(out);
        const thread = ev.find(e => e.type === 'thread.started')?.thread_id;
        if (!thread) throw failure(ev, err);
        const dir = path.join(codexHome, 'generated_images', thread);
        let files = [];
        try { files = (await fs.readdir(dir)).filter(f => /\.(png|jpe?g|webp)$/i.test(f)).sort(); } catch { /* none */ }
        if (!files.length) throw ev.some(e => e.type === 'turn.completed') ? new ServiceError('NO_IMAGE', 'Codex finished without making a picture. Try again, or rephrase the prompt.', 502) : failure(ev, err);
        const pics = [];
        for (const f of files) {
          const ext = path.extname(f).toLowerCase();
          pics.push({ bytes: await fs.readFile(path.join(dir, f)), mime: ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg' });
        }
        return { images: pics.slice(-1), thread };
      } finally {
        await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    },
    async chat({ model, effort, system, user, signal }) {
      const cwd = await workdir();
      try {
        const outFile = path.join(cwd, 'reply.txt');
        const args = [...base(model, effort), '-o', outFile, `${system}\n\nDo not run shell commands or use tools. Reply with the prompt text only.\n\n${user}`];
        const { out, err } = await run(codexPath, args, { signal, cwd });
        let text = '';
        try { text = (await fs.readFile(outFile, 'utf8')).trim(); } catch { /* none */ }
        if (!text) throw failure(events(out), err);
        return text;
      } finally {
        await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
