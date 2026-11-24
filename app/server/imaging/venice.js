// Venice.ai image API (https://docs.venice.ai). Ported from MISE. Called only from this Mac's Director server; the API key never
// leaves this Mac. Every call is paid from the Venice account's balance.
const BASE = 'https://api.venice.ai/api/v1';
const TIMEOUT_MS = 5 * 60 * 1000;

export class ServiceError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function plain(status, body, service = 'Venice') {
  const said = (body && (body.error?.message || body.error || body.message || body.details)) || '';
  const text = typeof said === 'string' ? said : JSON.stringify(said);
  if (status === 401 || status === 403) return new ServiceError('SERVICE_KEY', `${service} did not accept the API key. Check it in Settings → Image Services.`, 401);
  if (status === 402) return new ServiceError('SERVICE_BALANCE', `${service}: the balance is used up. Top up at venice.ai, then try again.`, 402);
  if (status === 422) return new ServiceError('CONTENT_POLICY', `${service} refused this picture under its content policy.${text ? ` (${text})` : ''}`, 422);
  if (status === 429) return new ServiceError('RATE_LIMITED', `${service} is busy (too many requests). Wait a moment and try again.`, 429);
  if (status === 400 || status === 415) return new ServiceError('SERVICE_REJECTED', `${service} rejected the request: ${text || 'bad request'}`, 400);
  return new ServiceError('SERVICE_FAILED', `${service} failed (${status})${text ? `: ${text}` : ''}`, 502);
}

const b64 = buf => Buffer.from(buf).toString('base64');
const randomSeed = () => Math.floor(Math.random() * 999999998) + 1;

export function veniceClient({ apiKey, fetchImpl = globalThis.fetch, base = BASE }) {
  if (!apiKey) throw new ServiceError('NO_KEY', 'Add your Venice API key in Settings → Image Services first.', 400);
  async function call(method, path, body, { binary = false } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal
      });
    } catch (err) {
      throw new ServiceError('SERVICE_UNREACHABLE', err.name === 'AbortError' ? 'Venice took too long to answer.' : `Venice could not be reached (${err.message}). Is this Mac online?`, 504);
    } finally {
      clearTimeout(timer);
    }
    const type = res.headers.get('content-type') || '';
    if (!res.ok) {
      let err = null;
      try { err = type.includes('json') ? await res.json() : { error: (await res.text()).slice(0, 300) }; } catch { /* empty */ }
      throw plain(res.status, err);
    }
    if (res.headers.get('x-venice-is-content-violation') === 'true') throw new ServiceError('CONTENT_POLICY', 'Venice blocked this picture under its content policy.', 422);
    if (binary && type.startsWith('image/')) return { bytes: Buffer.from(await res.arrayBuffer()), mime: type.split(';')[0], headers: res.headers };
    const json = await res.json();
    return { json, headers: res.headers };
  }

  return {
    async models(type) {
      return (await call('GET', `/models?type=${encodeURIComponent(type)}`)).json.data || [];
    },
    async balance() {
      return (await call('GET', '/billing/balance')).json;
    },
    async generate({ model, prompt, negativePrompt, aspectRatio, resolution, seed, variants = 1, safeMode = true }) {
      const s = Number.isInteger(seed) ? seed : randomSeed();
      const body = { model, prompt, seed: s, format: 'png', safe_mode: safeMode, variants: Math.max(1, Math.min(4, variants)), return_binary: false, hide_watermark: true };
      if (negativePrompt) body.negative_prompt = negativePrompt;
      if (aspectRatio) body.aspect_ratio = aspectRatio;
      if (resolution) body.resolution = resolution;
      const { json, headers } = await call('POST', '/image/generate', body);
      if (headers.get('x-venice-is-blurred') === 'true') throw new ServiceError('CONTENT_POLICY', 'Venice blurred this picture (Safe Mode is on). Turn Safe Mode off in Settings → Image Services if this is intended.', 422);
      const images = (json.images || []).map(i => ({ bytes: Buffer.from(i, 'base64'), mime: 'image/png' }));
      if (!images.length) throw new ServiceError('NO_IMAGE', 'Venice answered without a picture.', 502);
      return { images, seed: s };
    },
    // One image: /image/edit. Two or three: /image/multi-edit (the first is the base).
    async edit({ model, images, prompt, aspectRatio, safeMode = true }) {
      if (!images.length) throw new ServiceError('NO_REFERENCE', 'Choose an image to edit.', 400);
      const common = { prompt, safe_mode: safeMode, output_format: 'png' };
      if (aspectRatio) common.aspect_ratio = aspectRatio;
      const out = images.length === 1
        ? await call('POST', '/image/edit', { ...common, model, image: b64(images[0]) }, { binary: true })
        : await call('POST', '/image/multi-edit', { ...common, modelId: model, images: images.map(b64) }, { binary: true });
      if (!out.bytes) throw new ServiceError('NO_IMAGE', 'Venice answered without a picture.', 502);
      return { images: [{ bytes: out.bytes, mime: out.mime }] };
    },
    async upscale({ image, scale = 2 }) {
      const out = await call('POST', '/image/upscale', { image: b64(image), scale: scale === 4 ? 4 : 2 }, { binary: true });
      return { images: [{ bytes: out.bytes, mime: out.mime || 'image/png' }] };
    },
    async removeBackground({ image }) {
      const out = await call('POST', '/image/background-remove', { image: b64(image) }, { binary: true });
      return { images: [{ bytes: out.bytes, mime: out.mime || 'image/png' }] };
    },
    async chat({ model, system, user }) {
      const { json } = await call('POST', '/chat/completions', {
        model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        venice_parameters: { include_venice_system_prompt: false }
      });
      return String(json.choices?.[0]?.message?.content || '').trim();
    }
  };
}

// Price of one picture in USD from a model's listing (model_spec.pricing), or null if unknown.
export function priceOf(model, { resolution, tool = 'generate', scale = 2 } = {}) {
  const p = model?.model_spec?.pricing;
  if (!p) return null;
  const usd = v => (v && typeof v.usd === 'number' ? v.usd : typeof v === 'number' ? v : null);
  if (tool === 'upscale') return usd(p.upscale?.[`${scale}x`]) ?? usd(p.upscale) ?? null;
  const tier = resolution && p.resolutions?.[resolution];
  if (tier) return usd(tier);
  const direct = usd(tool === 'edit' ? p.inpaint : p.generation) ?? usd(p.inpaint) ?? usd(p.generation);
  if (direct !== null) return direct;
  const first = p.resolutions && Object.values(p.resolutions)[0];
  return usd(first);
}
