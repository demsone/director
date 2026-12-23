export type SourceType = 'Photography' | 'Design';
export const SOURCE_TYPES: SourceType[] = ['Photography', 'Design'];

export interface Prompt {
  id: string;
  name: string;
  category: string;
  useType: string;
  description: string;
  body: string;
  systemNote: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FileRef {
  id: string;
  filename: string;
  mime: string;
  size: number;
  hasPreview: boolean;
  /** Finder location when the source is linked rather than copied. */
  path?: string | null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  createdAt?: string;
  error?: boolean;
}

export interface Recommendation {
  rank: number;
  source: number;
  reason: string;
}

export interface RecordItem {
  id: string;
  kind: 'feedback' | 'compare';
  title: string;
  sourceType: SourceType;
  promptId: string | null;
  promptName: string;
  promptBody: string;
  model: string;
  projectId: string | null;
  projectTitle: string | null;
  output: string;
  recommendations: Recommendation[];
  favourite: boolean;
  createdAt: string;
  updatedAt: string;
  sources: FileRef[];
  messages?: ChatMessage[];
}

export interface Project {
  id: string;
  title: string;
  type: string;
  description: string;
  notes: string;
  favourite: boolean;
  createdAt: string;
  updatedAt: string;
  feedbackCount: number;
  compareCount: number;
  records?: RecordItem[];
}

export interface Settings {
  feedbackModel: string;
  compareModel: string;
  visionModel: string;
  endpoint: string;
  tone: string;
  warmth: string;
  fastAnswers: string;
  customInstructions: string;
  theme: string;
  accent: string;
  shopFolder: string;
  shopContextFile: string;
  shopBrief: string;
}

export type Verdict = 'pick' | 'maybe' | 'reject';
export type Decision = 'pending' | 'selected' | 'declined';
export type SheetStatus = 'open' | 'reviewed' | 'approved';

export interface Fix { text: string; done: boolean }

export interface ReviewPick {
  reviewId: string;
  imageId: string;
  verdict: Verdict;
  reason: string;
  collectionFit: string;
  fixes: Fix[];
  maxPrintSize: string;
  paper: string;
}

export interface SheetReview {
  id: string;
  agent: string;
  model: string;
  summary: string;
  createdAt: string;
  picks: ReviewPick[];
}

export interface SheetImage {
  id: string;
  fileId: string;
  filename: string;
  path: string;
  fileKey: string;
  position: number;
  decision: Decision;
  note: string;
  recheck: boolean;
  recheckNote: string;
  copiedTo: string | null;
  missing: boolean;
}

export interface ImageCheck {
  id: string;
  imageId: string;
  agent: string;
  verdict: 'ready' | 'needs_work';
  notes: string;
  createdAt: string;
}

export interface Sheet {
  id: string;
  title: string;
  collection: string;
  collectionPath: string;
  folderPath: string;
  brief: string;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  status: SheetStatus;
  photoCount: number;
  selectedCount: number;
  declinedCount: number;
  recheckCount: number;
  reviewCount: number;
  lastReviewAt: string | null;
  coverFileId: string | null;
  images?: SheetImage[];
  reviews?: SheetReview[];
  checks?: ImageCheck[];
  scan?: { added: number; failed: string[] };
  approval?: { selected: number; copied: string[]; skipped: string[] };
}

export interface HistoryEntry {
  type: 'note' | 'review' | 'check' | 'decision';
  source: string;
  date: string;
  kind: string;
  title?: string | null;
  verdict?: string | null;
  text: string;
  fixes?: Fix[];
  maxPrintSize?: string;
  paper?: string;
}

export interface ShopInfo {
  folder: string;
  ok: boolean;
  collections: { name: string; path: string; selects: string[] }[];
  brief: string;
  context: string;
  contextFile: string | null;
}

export interface AgentToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface Status {
  online: boolean;
  provider: string;
  model: string;
  models: string[];
  endpoint: string;
  error?: string;
}

export interface StorageInfo {
  dataDir: string;
  databasePath: string;
  filesDir: string;
  feedback: number;
  comparisons: number;
  projects: number;
  prompts: number;
  files: number;
  filesBytes: number;
  dbBytes: number;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body ?? {}),
  del: <T>(url: string) => request<T>('DELETE', url),
};

export const fileUrl = (f: FileRef | string, preview = true) => {
  const id = typeof f === 'string' ? f : f.id;
  return `/files/${id}${preview ? '/preview' : ''}`;
};

/** Creates a downscaled JPEG used for thumbnails and as the model's copy of the source. */
async function makePreview(file: File): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const max = 2048;
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.95));
  } catch {
    return null;
  }
}

/** Stores a browser-dropped image as a high-quality preview only; the original is not copied. */
export async function uploadSource(file: File): Promise<FileRef> {
  if (!file.type.startsWith('image/')) throw new Error('Source could not be read. Use an image file.');
  const preview = await makePreview(file);
  if (!preview) throw new Error('Source could not be read.');
  const res = await fetch('/api/files', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/jpeg',
      'x-filename': encodeURIComponent(file.name),
      'x-original-type': encodeURIComponent(file.type),
      'x-original-size': String(file.size),
    },
    body: preview,
  });
  const ref = await res.json();
  if (!res.ok) throw new Error(ref.error || 'Source could not be read.');
  return ref;
}

/** Opens the macOS file dialog; chosen images are linked in place, not copied. */
export async function pickFromFinder(multiple: boolean): Promise<FileRef[]> {
  return api.post<FileRef[]>('/api/files/pick', { multiple });
}

export interface StreamHandlers {
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ResponseUsage {
  id: string;
  model: string;
  effort: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  createdAt: string;
}

export interface LoggedResponse extends ResponseUsage {
  kind: string;
  sourceIds: string[];
  text: string;
}

/** POSTs to an SSE endpoint and resolves with the final text, model and usage. */
export async function streamRequest(url: string, body: unknown, h: StreamHandlers = {}): Promise<{ text: string; model: string; usage?: ResponseUsage }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: h.signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: { text: string; model: string; usage?: ResponseUsage } | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 2);
      if (!chunk.startsWith('data:')) continue;
      const msg = JSON.parse(chunk.slice(5));
      if (msg.error) throw new Error(msg.error);
      if (msg.delta) h.onDelta?.(msg.delta);
      if (msg.reasoning) h.onReasoning?.(msg.reasoning);
      if (msg.done) result = { text: msg.text, model: msg.model, usage: msg.usage };
    }
  }
  if (!result) throw new Error('The response ended unexpectedly.');
  return result;
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));

export function formatDate(iso?: string | null) {
  const d = iso ? new Date(iso) : new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'June', 'July', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
  return `${String(d.getDate()).padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

export function titleFromFilename(name: string) {
  return name.replace(/\.[^.]+$/, '');
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ---------- Retouch (darkroom fixes with AI image services) ----------
export type RetouchTool = 'refocus' | 'sharpen' | 'denoise' | 'dust' | 'spots' | 'fringe' | 'tones' | 'straighten' | 'restore'
  | 'fix' | 'mask' | 'upscale' | 'print' | 'background';

export interface RetouchAdvice {
  model: string;
  summary: string;
  suggestions: { tool: RetouchTool; reason: string; note: string }[];
}

export interface PrintSize { id: string; label: string; pixels: number }

export interface RefocusStatus {
  ready: boolean;
  python: boolean;
  weights: boolean;
  setup: { running: boolean; step: string; error: string };
  dir: string;
  downloadMb: number;
}

export interface RetouchVersion {
  id: string;
  photoId: string;
  parentId: string | null;
  fileId: string;
  path: string;
  tool: RetouchTool;
  service: string;
  model: string;
  note: string;
  prompt: string;
  costUsd: number | null;
  serviceSize: string;
  savedSize: string;
  savedTo: string | null;
  createdAt: string;
  missing: boolean;
}

export interface RetouchPhoto {
  id: string;
  fileId: string;
  path: string;
  filename: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  missing: boolean;
  /** Opened from Lightroom (Edit In): the file Send back replaces. */
  returnPath: string | null;
  returnedAt: string | null;
  versionCount: number;
  latestFileId: string | null;
  versions?: RetouchVersion[];
}

export interface RetouchJob {
  id: string;
  photoId: string;
  tool: RetouchTool;
  service: string;
  model: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  label: string;
  startedAt: string;
  finishedAt: string | null;
  error: { code: string; message: string } | null;
  versionId: string | null;
}

export interface ImageServiceModel { id: string; name: string; price: number | null; included?: boolean }

export interface ImageService {
  id: string;
  name: string;
  kind: 'venice' | 'codex' | 'custom' | 'mac';
  tools: RetouchTool[];
  models: ImageServiceModel[];
  defaultModel?: string;
  error: string | null;
  upscalePrice?: { 2: number | null; 4: number | null };
}

export interface ImageServiceSettings {
  venice: { configured: boolean; keyHint: string; safeMode: boolean };
  codex: { found: boolean; path: string; model: string; models: { id: string; name: string }[] };
  custom: { id: string; name: string; baseUrl: string; models: string[]; configured: boolean; keyHint: string }[];
  miseAvailable: boolean;
}

export function formatUsd(n: number | null | undefined) {
  if (n == null) return '';
  return n < 0.1 ? `$${n.toFixed(3).replace(/0$/, '')}` : `$${n.toFixed(2)}`;
}
