// ChatGPT through Codex on this Mac (Diego's ChatGPT plan, no API key). Director runs
// `codex exec` with Astra 6.3 at Medium or High reasoning effort. For pictures, Codex's own
// image tool makes the picture and saves it under ~/.codex/generated_images/<thread>/, where Director
// collects it. Reference images are attached with --image. Codex runs read-only in an empty
// folder: it cannot change your photos.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export class ServiceError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export const CODEX_MODELS = [
  { id: 'gpt-6.3-astra:medium', name: 'ChatGPT Astra 6.3 Medium', model: 'gpt-6.3-astra', effort: 'medium' },
  { id: 'gpt-6.3-astra:high', name: 'ChatGPT Astra 6.3 High', model: 'gpt-6.3-astra', effort: 'high' },
];
export const codexProfile = (id) => CODEX_MODELS.find((m) => m.id === id);
const TIMEOUT_MS = 12 * 60 * 1000;

// Where the codex command is: a saved path, the copy inside the ChatGPT app (kept up to date with
// the newest models), or the usual install places.
export async function findCodex(saved) {
  const home = os.homedir();
  const candidates = [saved, '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(home, '.local/bin/codex')].filter(Boolean);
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
  const base = (model, effort) => ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-m', model, '-c', `model_reasoning_effort="${effort}"`];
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
    // A written answer about the attached photos, with Codex's token counts.
    async answer({ model, effort, prompt, images = [], signal }) {
      const cwd = await workdir();
      try {
        const files = [];
        for (const [n, img] of images.entries()) {
          const file = path.join(cwd, `image-${n + 1}.${img.mime === 'image/png' ? 'png' : 'jpg'}`);
          await fs.writeFile(file, img.bytes);
          files.push(file);
        }
        const outFile = path.join(cwd, 'reply.txt');
        const args = [...base(model, effort), '-o', outFile, `Do not run shell commands, read or write files, or use tools. Answer in text only.\n\n${prompt}`, ...files.flatMap((f) => ['-i', f])];
        const { out, err } = await run(codexPath, args, { signal, cwd });
        const ev = events(out);
        let text = '';
        try { text = (await fs.readFile(outFile, 'utf8')).trim(); } catch { /* none */ }
        if (!text) throw failure(ev, err);
        const usage = ev.find((e) => e.type === 'turn.completed')?.usage || {};
        return { text, inputTokens: usage.input_tokens ?? null, outputTokens: usage.output_tokens ?? null };
      } finally {
        await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
