import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  api, fileUrl, formatDate, formatUsd,
  type ImageService, type PrintSize, type RefocusStatus, type RetouchAdvice, type RetouchJob, type RetouchPhoto, type RetouchTool, type RetouchVersion,
} from '../api';
import { TopBar, Header } from '../components/Shell';
import { Select } from '../components/Select';
import { useApp, emptyFeedback } from '../store';
import { ZoomStage, drawStrokes, type Stroke } from '../components/ZoomStage';

type Mode = 'view' | 'compare' | 'mask';
interface ToolDef { id: RetouchTool; group: string; label: string; button: string; desc: string; note?: { label: string; placeholder: string; required: boolean }; scale?: 2 | 4; model: boolean; local?: boolean }

const SAME = 'Saved at the exact pixel size and format of the one it was made from.';
const ADD_NOTE = { label: 'Anything to add (optional)', required: false };
const TOOLS: ToolDef[] = [
  { id: 'refocus', group: 'Focus & noise', label: 'Refocus', button: 'Refocus', model: false, local: true,
    desc: `For a small focus miss. Runs free on this Mac at full resolution and undoes the blur without redrawing anything, so eyes, faces and patterns cannot change. Subtler than Sharpen, but honest. ${SAME}` },
  { id: 'sharpen', group: 'Focus & noise', label: 'Sharpen', button: 'Sharpen', model: true,
    desc: `AI focus restoration through an image service for a clearly blurred shot. The service redraws the photo from a 2048 px copy: stronger, but eyes, faces and fine patterns can change. For a small miss use Refocus. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. focus on the eyes; the background should stay soft' } },
  { id: 'denoise', group: 'Focus & noise', label: 'Denoise', button: 'Denoise', model: true,
    desc: `Removes high-ISO noise and blotchy shadows, keeps real texture and a fine natural grain. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. the shadows on the left are the worst' } },
  { id: 'dust', group: 'Clean up', label: 'Dust & Scratches', button: 'Dust & Scratches', model: true,
    desc: `For film and print scans: removes dust, hairs, lint and scratches, keeps the film grain. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. there is a long scratch across the sky' } },
  { id: 'spots', group: 'Clean up', label: 'Remove Sensor Spots', button: 'Sensor Spots', model: true,
    desc: `Finds and removes sensor dust spots (soft dark blobs in skies and plain areas) by itself, no painting needed. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. two spots in the top right of the sky' } },
  { id: 'fringe', group: 'Clean up', label: 'Fix Fringing', button: 'Fix Fringing', model: true,
    desc: `Removes purple and green fringes (chromatic aberration) on high-contrast edges. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. on the branches against the sky' } },
  { id: 'mask', group: 'Clean up', label: 'Paint & Fix', button: 'Paint & Fix', model: true,
    desc: 'Paint over the area to change, then say what to do there. Only the painted area changes. Uses Venice.',
    note: { label: 'What to do in the painted area', placeholder: 'e.g. remove the sensor spot; remove the power line', required: true } },
  { id: 'tones', group: 'Tone & shape', label: 'Recover Highlights / Shadows', button: 'Highlights / Shadows', model: true,
    desc: `Brings back detail in blown highlights and blocked shadows, like careful dodging and burning. No HDR look; the mood stays. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. mostly the sky; keep the shadows deep' } },
  { id: 'straighten', group: 'Tone & shape', label: 'Straighten / Perspective', button: 'Straighten', model: true,
    desc: `Levels a tilted horizon and stands leaning buildings upright, cropping only what the correction needs. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. the horizon tilts down to the right' } },
  { id: 'restore', group: 'Tone & shape', label: 'Restore Old Photo', button: 'Restore Old Photo', model: true,
    desc: `For faded, cracked or stained prints and scans: repairs damage and the colour shift of age, keeps the character. Never colourises. ${SAME}`,
    note: { ...ADD_NOTE, placeholder: 'e.g. a crease runs across the bottom left corner' } },
  { id: 'fix', group: 'Your words', label: 'Fix', button: 'Fix…', model: true,
    desc: `Describe one fix in plain words. Everything else in the photograph stays as it is. ${SAME}`,
    note: { label: 'What to fix', placeholder: 'e.g. remove the exit sign above the door', required: true } },
  { id: 'upscale', group: 'Size & output', label: 'Upscale 2×', button: 'Upscale 2×', scale: 2, model: false, desc: 'AI upscale to twice the pixel size. Works from a 2048 px copy, so it suits small files. Uses Venice. For a raw file, Lightroom\'s Enhance → Super Resolution is free and keeps the raw.' },
  { id: 'upscale', group: 'Size & output', label: 'Upscale 4×', button: 'Upscale 4×', scale: 4, model: false, desc: 'AI upscale to four times the pixel size, from a 1024 px copy. Uses Venice.' },
  { id: 'print', group: 'Size & output', label: 'Print Ready', button: 'Print Ready', model: false,
    desc: 'The exact pixel size for a print at 300 ppi, with 300 ppi written into the file. Large photos are resized on this Mac (free); a small one is first enlarged with Venice\'s AI upscaler.' },
  { id: 'background', group: 'Size & output', label: 'Remove Background', button: 'Remove Background', model: false, desc: 'Cuts the subject out onto a transparent background (PNG). Uses Venice.' },
];
const GROUPS = [...new Set(TOOLS.map((t) => t.group))];
const toolKey = (t: ToolDef) => (t.scale ? `${t.id}-${t.scale}` : t.id);
const VERSION_LABEL: Record<RetouchTool, string> = {
  refocus: 'Refocused',
  sharpen: 'Sharpened', denoise: 'Denoised', dust: 'Dust cleaned', spots: 'Spots removed', fringe: 'Fringing fixed',
  tones: 'Tones recovered', straighten: 'Straightened', restore: 'Restored', fix: 'Fixed', mask: 'Painted fix',
  upscale: 'Upscaled', print: 'Print ready', background: 'No background',
};
const versionLabel = (v: RetouchVersion) => (v.tool === 'upscale' ? `${VERSION_LABEL.upscale} ${/4/.test(v.model) ? '4×' : '2×'}`
  : v.tool === 'print' ? `Print ready · ${v.model.split(' at ')[0]}` : VERSION_LABEL[v.tool] || v.tool);

function remember(key: string, value?: string) {
  try {
    if (value === undefined) return localStorage.getItem(`retouch.${key}`) || '';
    localStorage.setItem(`retouch.${key}`, value);
  } catch { /* storage unavailable */ }
  return '';
}

// ---------------------------------------------------------------- mask painting
// The mask is sent at the size of the preview the service sees: white = change, black = keep.
function maskPng(strokes: Stroke[], width: number, height: number) {
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  drawStrokes(ctx, strokes, '#fff');
  return c.toDataURL('image/png');
}

// ---------------------------------------------------------------- page
export default function RetouchPhoto() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [photo, setPhoto] = useState<RetouchPhoto | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [services, setServices] = useState<ImageService[] | null>(null);
  const [jobs, setJobs] = useState<RetouchJob[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>('original');
  const [toolId, setToolId] = useState<string>('refocus');
  const [note, setNote] = useState('');
  const [service, setService] = useState(remember('service'));
  const [model, setModel] = useState(remember('model'));
  const [mode, setMode] = useState<Mode>('view');
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [brush, setBrush] = useState(40);
  const [editingTitle, setEditingTitle] = useState(false);
  const [printSizes, setPrintSizes] = useState<PrintSize[]>([]);
  const [printSize, setPrintSize] = useState(remember('printSize') || 'A3');
  const [advice, setAdvice] = useState<{ busy: boolean; data: RetouchAdvice | null; error: string; for: string }>({ busy: false, data: null, error: '', for: '' });
  const [refocusState, setRefocusState] = useState<RefocusStatus | null>(null);
  const [blur, setBlur] = useState(['normal', 'slight', 'strong'].includes(remember('blur')) ? remember('blur') : 'normal');
  const [strength, setStrength] = useState(Number(remember('strength')) || 100);
  const known = useRef<Map<string, RetouchJob['status']>>(new Map());
  const { feedback, setFeedback } = useApp();

  const load = useCallback(() => api.get<RetouchPhoto>(`/api/retouch/photos/${id}`).then(setPhoto).catch((e) => setError(e.message)), [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api.get<ImageService[]>('/api/retouch/services').then(setServices).catch((e) => setNotice(e.message)); }, []);
  useEffect(() => { api.get<PrintSize[]>('/api/retouch/print-sizes').then(setPrintSizes).catch(() => {}); }, []);
  const loadRefocus = useCallback(() => api.get<RefocusStatus>('/api/retouch/refocus').then(setRefocusState).catch(() => {}), []);
  useEffect(() => { loadRefocus(); }, [loadRefocus]);
  useEffect(() => {
    if (!refocusState?.setup.running) return;
    const t = setInterval(loadRefocus, 2000);
    return () => clearInterval(t);
  }, [refocusState?.setup.running, loadRefocus]);

  // Jobs run on the server; while any is running for this photo, check every two seconds.
  const pollJobs = useCallback(async () => {
    const list = await api.get<RetouchJob[]>(`/api/retouch/jobs?photoId=${id}`).catch(() => null);
    if (!list) return;
    let newest: string | null = null;
    for (const j of list) {
      const was = known.current.get(j.id);
      if (was === 'running' && j.status === 'done' && j.versionId) newest = j.versionId;
      known.current.set(j.id, j.status);
    }
    setJobs(list);
    if (newest) {
      await load();
      setSelected(newest);
      setMode('compare');
      setNotice('New version ready. Drag the divider to compare.');
    }
  }, [id, load]);
  useEffect(() => { pollJobs(); }, [pollJobs]);
  const running = jobs.some((j) => j.status === 'running');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(pollJobs, 2000);
    return () => clearInterval(t);
  }, [running, pollJobs]);

  const tool = TOOLS.find((t) => toolKey(t) === toolId) || TOOLS[0];
  const usable = useMemo(() => (services || []).filter((s) => s.tools.includes(tool.id) && !s.error), [services, tool.id]);
  const svc = usable.find((s) => s.id === service) || usable[0] || null;
  const modelList = svc?.models || [];
  const chosenModel = modelList.find((m) => m.id === model) || modelList.find((m) => m.id === svc?.defaultModel) || modelList[0] || null;

  // Leaving mask mode when the tool changes away from Paint & Fix.
  useEffect(() => { if (tool.id === 'mask') setMode('mask'); else setMode((m) => (m === 'mask' ? 'view' : m)); }, [tool.id]);

  if (error) {
    return (
      <main className="main">
        <div className="page stack-36">
          <TopBar back={{ label: 'Back to Retouch', onClick: () => navigate('/retouch') }} />
          <div className="empty"><div className="output-status">Photo unavailable</div><p>{error}</p></div>
        </div>
      </main>
    );
  }
  if (!photo) return <main className="main"><div className="page"><TopBar /></div></main>;

  const versions = photo.versions || [];
  const version = versions.find((v) => v.id === selected) || null;
  const current = version ? { fileId: version.fileId, path: version.path } : { fileId: photo.fileId, path: photo.path };
  const parent = version ? (versions.find((v) => v.id === version.parentId) || null) : null;
  const beforeFileId = version ? (parent ? parent.fileId : photo.fileId) : null;
  const sourceLabel = version ? versionLabel(version) : 'Original';
  const myJobs = jobs.filter((j) => j.status === 'running' || (j.status === 'failed' && !dismissed.includes(j.id)));

  const isPrint = tool.id === 'print';
  const isLocal = !!tool.local;
  const refocusReady = !!refocusState?.ready;
  const needsSetup = isLocal && !refocusReady;
  const setupRefocus = async () => {
    try { setRefocusState(await api.post<RefocusStatus>('/api/retouch/refocus/setup')); } catch (e) { setNotice((e as Error).message); }
  };
  const price = (() => {
    if (isPrint) return '';
    if (isLocal) return 'free';
    if (!svc) return '';
    if (svc.kind === 'codex') return 'ChatGPT plan';
    if (svc.kind === 'mac') return 'free';
    if (tool.id === 'upscale') return formatUsd(svc.upscalePrice?.[tool.scale || 2] ?? null);
    if (tool.id === 'background') return '';
    if (chosenModel?.included) return 'included';
    return formatUsd(chosenModel?.price ?? null);
  })();

  const start = async () => {
    setNotice('');
    if (tool.note?.required && !note.trim()) { setNotice(`${tool.note.label} first.`); return; }
    let mask: string | undefined;
    if (tool.id === 'mask') {
      if (!strokes.length) { setNotice('Paint over the area to fix first.'); return; }
      const canvas = document.querySelector<HTMLCanvasElement>('canvas.rt-mask-canvas');
      if (!canvas?.width) { setNotice('The picture is still loading.'); return; }
      mask = maskPng(strokes, canvas.width, canvas.height);
    }
    if (needsSetup) { setNotice('Set up Refocus first.'); return; }
    if (!svc && !isPrint && !isLocal) { setNotice('No image service is ready for this fix. Set one up in Settings → Image Services.'); return; }
    try {
      const j = await api.post<RetouchJob>('/api/retouch/jobs', {
        photoId: photo.id, versionId: version?.id || null, tool: tool.id, scale: tool.scale, service: isLocal ? 'local' : isPrint ? 'auto' : svc!.id,
        blur: isLocal ? blur : undefined, strength: isLocal ? strength / 100 : undefined,
        model: tool.model ? chosenModel?.id : undefined, note: tool.note ? note.trim() : '', mask, printSize: isPrint ? printSize : undefined,
      });
      known.current.set(j.id, 'running');
      setJobs((js) => [...js, j]);
      if (tool.id === 'mask') setStrokes([]);
    } catch (e) { setNotice((e as Error).message); }
  };

  const chooseTool = (key: string, withNote?: string) => {
    setToolId(key);
    setNotice('');
    if (withNote !== undefined) setNote(withNote);
  };

  const ask = async () => {
    const forKey = version?.id || 'original';
    setAdvice({ busy: true, data: null, error: '', for: forKey });
    try {
      const data = await api.post<RetouchAdvice>(`/api/retouch/photos/${photo.id}/advise`, { versionId: version?.id || null });
      setAdvice({ busy: false, data, error: '', for: forKey });
    } catch (e) { setAdvice({ busy: false, data: null, error: (e as Error).message, for: forKey }); }
  };

  const sendToDarkroom = () => {
    if (feedback.sources.length && !window.confirm('Director already has a photo open for feedback. Replace it with this one? Unsaved feedback there is discarded.')) return;
    const filename = current.path.split('/').pop() || photo.filename;
    const ext = filename.split('.').pop()?.toLowerCase() || 'jpg';
    const mime = ext === 'png' ? 'image/png' : ext === 'tif' || ext === 'tiff' ? 'image/tiff' : 'image/jpeg';
    setFeedback(() => ({
      ...emptyFeedback(), sourceType: 'Photography', title: `${photo.title} · ${sourceLabel}`,
      sources: [{ id: current.fileId, filename, mime, size: 0, hasPreview: true, path: current.path }],
    }));
    navigate('/director');
  };

  const cancel = (j: RetouchJob) => api.post(`/api/retouch/jobs/${j.id}/cancel`).then(pollJobs);
  const reveal = (p: string) => api.post('/api/retouch/reveal', { path: p }).catch((e) => setNotice(e.message));
  const sendBack = async (v: RetouchVersion) => {
    const file = photo.returnPath!.split('/').pop();
    const first = !photo.returnedAt;
    if (!window.confirm(`Send this ${versionLabel(v).toLowerCase()} version back to Lightroom? It replaces ${file}, the file Lightroom made for Director, so Lightroom shows the fix next to your raw file.${first ? ' Director keeps a copy of that file as it was.' : ''}`)) return;
    try {
      setPhoto(await api.post<RetouchPhoto>(`/api/retouch/versions/${v.id}/return`));
      setNotice(`Sent back to Lightroom: ${file}. Lightroom updates it in a few seconds.`);
    } catch (e) { setNotice((e as Error).message); }
  };
  const saveNext = async (v: RetouchVersion) => {
    try {
      const p = await api.post<RetouchPhoto>(`/api/retouch/versions/${v.id}/save`);
      setPhoto(p);
      const saved = p.versions?.find((x) => x.id === v.id)?.savedTo;
      setNotice(saved ? `Saved next to the original: ${saved.split('/').pop()}` : 'Saved.');
    } catch (e) { setNotice((e as Error).message); }
  };
  const deleteVersion = async (v: RetouchVersion) => {
    if (!window.confirm(`Delete this ${versionLabel(v).toLowerCase()} version? Director's copy is deleted.${v.savedTo ? ' The copy saved next to the original stays.' : ''} The original is not touched.`)) return;
    setPhoto(await api.del<RetouchPhoto>(`/api/retouch/versions/${v.id}`));
    setSelected('original');
    setMode('view');
  };
  const rename = async (title: string) => {
    setEditingTitle(false);
    if (title.trim() && title.trim() !== photo.title) setPhoto(await api.patch<RetouchPhoto>(`/api/retouch/photos/${photo.id}`, { title }));
  };

  const layer = (fileId: string) => ({ full: `/api/retouch/full/${fileId}`, preview: fileUrl(fileId) });
  const stageMode: Mode = mode === 'compare' && !version ? 'view' : mode;

  return (
    <main className="main">
      <div className="page stack-36" style={{ maxWidth: 1400 }}>
        <TopBar back={{ label: 'Back to Retouch', onClick: () => navigate('/retouch') }} />
        <Header
          breadcrumb="Director / Retouch"
          title={editingTitle
            ? <input className="h2-input" defaultValue={photo.title} autoFocus onBlur={(e) => rename(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditingTitle(false); }} />
            : <h1 className="h2 trim" onDoubleClick={() => setEditingTitle(true)} title="Double-click to rename">{photo.title}</h1>}
          subtitle={photo.missing ? `The original is missing: ${photo.path}` : photo.returnPath ? `From Lightroom · ${photo.returnPath}` : photo.path}
        />

        <div className="rt-work">
          <section className="rt-stage-col" aria-label="Photo">
            <div className="rt-stage-bar">
              <span className="sheet-meta">{sourceLabel}{version?.savedSize ? ` · ${version.savedSize}` : ''}</span>
              <div className="row gap-8">
                <button type="button" className={`btn secondary small rt-seg${stageMode === 'view' ? ' on' : ''}`} onClick={() => setMode('view')} disabled={tool.id === 'mask'}>Single</button>
                <button type="button" className={`btn secondary small rt-seg${stageMode === 'compare' ? ' on' : ''}`} onClick={() => setMode('compare')} disabled={!version || tool.id === 'mask'}>Before / After</button>
              </div>
            </div>
            <ZoomStage
              mode={stageMode}
              after={layer(current.fileId)}
              before={beforeFileId ? layer(beforeFileId) : null}
              afterLabel={sourceLabel}
              beforeLabel={parent ? versionLabel(parent) : 'Original'}
              mask={{ strokes, setStrokes, brush }}
            />
            <div className="rt-strip" role="listbox" aria-label="Versions">
              {[{ key: 'original', fileId: photo.fileId, label: 'Original', sub: photo.filename }, ...versions.map((v) => ({ key: v.id, fileId: v.fileId, label: versionLabel(v), sub: formatDate(v.createdAt) }))].map((t) => (
                <button key={t.key} type="button" role="option" aria-selected={selected === t.key} className={`rt-thumb${selected === t.key ? ' active' : ''}`}
                  onClick={() => { setSelected(t.key); if (t.key === 'original' && mode === 'compare') setMode('view'); }}>
                  <span className="rt-thumb-img"><img src={fileUrl(t.fileId)} alt="" loading="lazy" /></span>
                  <span className="rt-thumb-label">{t.label}</span>
                  <span className="rt-thumb-sub">{t.sub}</span>
                </button>
              ))}
              {myJobs.filter((j) => j.status === 'running').map((j) => (
                <div key={j.id} className="rt-thumb working"><span className="rt-thumb-img"><span className="rt-spin" aria-hidden="true" /></span><span className="rt-thumb-label">{j.label}…</span></div>
              ))}
            </div>
          </section>

          <aside className="rt-panel" aria-label="This photo">
            <div className="rt-sec">
              <h3 className="rt-sec-title">This photo · {sourceLabel}</h3>
              {GROUPS.map((g) => (
                <div key={g} className="rt-group">
                  <span className="rt-group-title">{g}</span>
                  <div className="rt-tools">
                    {TOOLS.filter((t) => t.group === g).map((t) => (
                      <button key={toolKey(t)} type="button" className={`btn secondary small rt-tool${toolKey(t) === toolId ? ' on' : ''}`} onClick={() => chooseTool(toolKey(t))}>{t.button}</button>
                    ))}
                  </div>
                </div>
              ))}
              <div className="rt-tool-head">{tool.label}</div>
              <p className="help">{tool.desc}</p>
              {isPrint && (
                <div className="rt-field">
                  <span className="form-label regular">Print size</span>
                  <Select value={printSize} size="h40" primaryText
                    options={printSizes.map((s) => ({ value: s.id, label: `${s.label} · ${s.pixels} px long side` }))}
                    onChange={(v) => { setPrintSize(v); remember('printSize', v); }} ariaLabel="Print size" />
                </div>
              )}
              {isLocal && refocusReady && (
                <>
                  <div className="rt-field">
                    <span className="form-label regular">How soft is it?</span>
                    <Select value={blur} size="h40" primaryText
                      options={[
                        { value: 'normal', label: 'Normal · a small miss (start here)' },
                        { value: 'slight', label: 'Slight · a hair off' },
                        { value: 'strong', label: 'Strong · clearly soft' },
                      ]}
                      onChange={(v) => { setBlur(v); remember('blur', v); }} ariaLabel="Blur size" />
                  </div>
                  <div className="rt-maskbar">
                    <label className="form-label regular" htmlFor="rt-strength">Strength</label>
                    <input id="rt-strength" type="range" min={25} max={150} step={5} value={strength} onChange={(e) => { setStrength(Number(e.target.value)); remember('strength', e.target.value); }} />
                    <span className="sheet-meta">{strength}%</span>
                  </div>
                </>
              )}
              {needsSetup && refocusState && (
                <div className="rt-field">
                  <p className="help">
                    {refocusState.setup.running ? `Setting up Refocus: ${refocusState.setup.step}…`
                      : `Refocus needs a one-time setup: the model (${refocusState.downloadMb} MB, from its authors' GitHub) and PyTorch${refocusState.python ? ' (already installed)' : ' (about 400 MB)'}. After that it works offline.`}
                  </p>
                  {refocusState.setup.error && <div className="form-error" role="alert">{refocusState.setup.error}</div>}
                  {!refocusState.setup.running && <button type="button" className="btn secondary small" style={{ padding: '0 14px', alignSelf: 'flex-start' }} onClick={setupRefocus}>Set up Refocus</button>}
                </div>
              )}
              {tool.id === 'mask' && (
                <div className="rt-maskbar">
                  <label className="form-label regular" htmlFor="rt-brush">Brush</label>
                  <input id="rt-brush" type="range" min={6} max={140} value={brush} onChange={(e) => setBrush(Number(e.target.value))} />
                  <button type="button" className="btn secondary small" style={{ padding: '0 12px' }} onClick={() => setStrokes((s) => s.slice(0, -1))} disabled={!strokes.length}>Undo</button>
                  <button type="button" className="btn secondary small" style={{ padding: '0 12px' }} onClick={() => setStrokes([])} disabled={!strokes.length}>Clear</button>
                </div>
              )}
              {tool.note && (
                <div className="rt-field">
                  <label className="form-label regular" htmlFor="rt-note">{tool.note.label}</label>
                  <textarea id="rt-note" className="textarea" rows={3} value={note} placeholder={tool.note.placeholder} onChange={(e) => setNote(e.target.value)} />
                </div>
              )}
              {!isPrint && !isLocal && <div className="rt-field">
                <span className="form-label regular">Service</span>
                <Select value={svc?.id || null} size="h40" primaryText placeholder={services ? 'No service ready' : 'Loading…'}
                  options={usable.map((s) => ({ value: s.id, label: s.name }))}
                  onChange={(v) => { setService(v); remember('service', v); }} ariaLabel="Image service" disabled={!usable.length} />
              </div>}
              {tool.model && svc && (
                <div className="rt-field">
                  <span className="form-label regular">Model</span>
                  <Select value={chosenModel?.id || null} size="h40" primaryText
                    options={modelList.map((m) => ({ value: m.id, label: `${m.name}${m.included ? ' · included' : m.price != null ? ` · ${formatUsd(m.price)}` : ''}` }))}
                    onChange={(v) => { setModel(v); remember('model', v); }} ariaLabel="Model" />
                </div>
              )}
              {services && !usable.length && !isPrint && !isLocal && (
                <p className="help">
                  {tool.id === 'mask' || tool.id === 'upscale' || tool.id === 'background' ? `${tool.label} uses Venice. ` : ''}
                  Set up an image service in <a href="/settings/image-services" onClick={(e) => { e.preventDefault(); navigate('/settings/image-services'); }}>Settings → Image Services</a>.
                </p>
              )}
              <button type="button" className="btn full" onClick={start} disabled={(!svc && !isPrint && !isLocal) || needsSetup || photo.missing}>
                {tool.label}{price ? ` · ${price}` : ''}
              </button>
              <p className="help">Works on: {sourceLabel}. The result is a new version; nothing is overwritten.</p>
              {notice && <div className="form-error" role="status">{notice}</div>}
            </div>

            <div className="rt-sec">
              <h3 className="rt-sec-title">Ask Director</h3>
              <p className="help">Your local vision model looks at {version ? 'this version' : 'the photo'} and says which fixes it needs. Free, runs on this Mac.</p>
              <button type="button" className="btn secondary small" style={{ padding: '0 14px', alignSelf: 'flex-start' }} onClick={ask} disabled={advice.busy}>
                {advice.busy ? 'Looking…' : 'Ask Director what to fix'}
              </button>
              {advice.error && <div className="form-error" role="alert">{advice.error}</div>}
              {advice.data && advice.for === (version?.id || 'original') && (
                <div className="rt-advice">
                  {advice.data.summary && <p className="sheet-text">{advice.data.summary}</p>}
                  {advice.data.suggestions.length === 0 && <p className="help">Nothing to fix.</p>}
                  {advice.data.suggestions.map((s, i) => {
                    const t = TOOLS.find((x) => x.id === s.tool) || TOOLS[0];
                    return (
                      <button key={i} type="button" className="rt-advice-item" onClick={() => chooseTool(toolKey(t), s.tool === 'fix' ? s.note : (t.note ? s.note : ''))}>
                        <b>{t.label}</b>
                        <span>{s.reason}</span>
                        {s.note && s.tool !== 'fix' && <span className="muted">{s.note}</span>}
                        {s.tool === 'fix' && s.note && <span className="muted">“{s.note}”</span>}
                      </button>
                    );
                  })}
                  <span className="sheet-history-source">{advice.data.model}</span>
                </div>
              )}
            </div>

            {myJobs.length > 0 && (
              <div className="rt-sec">
                <h3 className="rt-sec-title">Working</h3>
                {myJobs.map((j) => j.status === 'running' ? (
                  <div key={j.id} className="rt-job"><span className="rt-spin" aria-hidden="true" /><span>{j.label} · {j.model || (j.service === 'local' ? 'this Mac' : j.service)}</span>
                    <button type="button" className="btn secondary small" style={{ padding: '0 12px' }} onClick={() => cancel(j)}>Stop</button></div>
                ) : (
                  <div key={j.id} className="rt-job failed" role="alert"><span>{j.label} failed: {j.error?.message || 'unknown error'}</span>
                    <button type="button" className="btn secondary small" style={{ padding: '0 12px' }} onClick={() => setDismissed((d) => [...d, j.id])}>OK</button></div>
                ))}
              </div>
            )}

            <div className="rt-sec">
              <h3 className="rt-sec-title">{version ? 'This version' : 'Original'}</h3>
              {version ? (
                <dl className="rt-info">
                  <dt>Made with</dt><dd>{VERSION_LABEL[version.tool] || version.tool} · {version.service === 'codex' ? 'ChatGPT' : version.service === 'venice' ? 'Venice' : version.service === 'local' ? 'this Mac' : services?.find((x) => x.id === version.service)?.name || 'Other service'} · {version.model}</dd>
                  <dt>Made from</dt><dd>{parent ? versionLabel(parent) : 'Original'}</dd>
                  {version.note && <><dt>Note</dt><dd>{version.note}</dd></>}
                  <dt>Size</dt><dd>{version.savedSize}{version.serviceSize && version.serviceSize !== version.savedSize ? ` (service gave ${version.serviceSize})` : ''}</dd>
                  {version.costUsd != null && <><dt>Cost</dt><dd>{formatUsd(version.costUsd)}</dd></>}
                  <dt>Date</dt><dd>{formatDate(version.createdAt)}</dd>
                  {version.savedTo && <><dt>Saved to</dt><dd className="mono">{version.savedTo}</dd></>}
                </dl>
              ) : (
                <dl className="rt-info">
                  <dt>{photo.returnedAt ? 'Kept copy' : 'File'}</dt><dd className="mono">{photo.path}</dd>
                  {photo.returnPath && photo.returnPath !== photo.path && <><dt>Lightroom</dt><dd className="mono">{photo.returnPath}</dd></>}
                </dl>
              )}
              <div className="rt-tools">
                {version && photo.returnPath && <button type="button" className="btn small" style={{ padding: '0 14px' }} onClick={() => sendBack(version)} disabled={version.missing}>{version.savedTo === photo.returnPath ? 'Sent back · send again' : 'Send back to Lightroom'}</button>}
                {version && <button type="button" className={`btn${photo.returnPath ? ' secondary' : ''} small`} style={{ padding: '0 14px' }} onClick={() => saveNext(version)} disabled={version.missing}>{version.savedTo && version.savedTo !== photo.returnPath ? 'Save another copy' : 'Save next to original'}</button>}
                <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={() => reveal(version?.savedTo || current.path)}>Show in Finder</button>
                <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={sendToDarkroom} title="Opens it in Director for photography feedback; saved feedback appears in Darkroom">Send to Darkroom</button>
                {version && <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={() => deleteVersion(version)}>Delete…</button>}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </main>
  );
}
