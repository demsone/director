// Any other image service that speaks the OpenAI Images API (for example OpenAI's own API, or a
// local server): POST {baseUrl}/images/generations and {baseUrl}/images/edits. Diego enters the
// address, an API key and the model names in Settings → Image Services.
import { ServiceError } from './venice.js';

const TIMEOUT_MS = 5 * 60 * 1000;

export function customClient({ name = 'Custom service', baseUrl, apiKey, fetchImpl = globalThis.fetch }) {
  if (!baseUrl) throw new ServiceError('NO_SERVICE', `${name}: add its address in Settings → Image Services.`, 400);
  const root = baseUrl.replace(/\/+$/, '');
  async function call(path, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(`${root}${path}`, { ...init, headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...(init.headers || {}) }, signal: ctrl.signal });
    } catch (err) {
      throw new ServiceError('SERVICE_UNREACHABLE', `${name} could not be reached (${err.message}).`, 504);
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try { json = await res.json(); } catch { /* not json */ }
    if (!res.ok) {
      const msg = json?.error?.message || json?.error || `status ${res.status}`;
      if (res.status === 401 || res.status === 403) throw new ServiceError('SERVICE_KEY', `${name} did not accept the API key.`, 401);
      throw new ServiceError('SERVICE_FAILED', `${name}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, res.status === 422 ? 422 : 502);
    }
    return json;
  }
  async function pictures(json) {
    const out = [];
    for (const d of json?.data || []) {
      if (d.b64_json) out.push({ bytes: Buffer.from(d.b64_json, 'base64'), mime: 'image/png' });
      else if (d.url) {
        const r = await fetchImpl(d.url);
        out.push({ bytes: Buffer.from(await r.arrayBuffer()), mime: (r.headers.get('content-type') || 'image/png').split(';')[0] });
      }
    }
    if (!out.length) throw new ServiceError('NO_IMAGE', `${name} answered without a picture.`, 502);
    return out;
  }
  return {
    async generate({ model, prompt, variants = 1, size }) {
      const body = { model, prompt, n: Math.max(1, Math.min(4, variants)) };
      if (size) body.size = size;
      return { images: await pictures(await call('/images/generations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })) };
    },
    async edit({ model, images, prompt }) {
      const form = new FormData();
      form.append('model', model);
      form.append('prompt', prompt);
      images.forEach((b, i) => form.append(images.length > 1 ? 'image[]' : 'image', new Blob([b], { type: 'image/png' }), `image-${i + 1}.png`));
      return { images: await pictures(await call('/images/edits', { method: 'POST', body: form })) };
    }
  };
}
