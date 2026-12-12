import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

// A darkroom loupe: scroll to zoom where the pointer is, drag to move, keyboard zoom steps, and a
// before/after split that stays locked to the same spot at any zoom. 100% means one photo pixel per
// screen pixel (Retina aware), like Lightroom's 1:1. Zoom and position are kept when you switch
// versions, so the same spot can be compared across fixes.

export interface Stroke { size: number; points: [number, number][] }
export interface Layer { full: string; preview: string }

interface Props {
  after: Layer;
  before?: Layer | null;
  mode: 'view' | 'compare' | 'mask';
  mask?: { strokes: Stroke[]; setStrokes: (fn: (s: Stroke[]) => Stroke[]) => void; brush: number };
  afterLabel?: string;
  beforeLabel?: string;
}

const STEPS = [12.5, 25, 33.3, 50, 66.7, 100, 150, 200, 300, 400, 800, 1600];
const MAX_PCT = 1600;
const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
};

export function drawStrokes(ctx: CanvasRenderingContext2D, strokes: Stroke[], color: string) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    ctx.lineWidth = s.size;
    if (s.points.length === 1) {
      ctx.beginPath();
      ctx.arc(s.points[0][0], s.points[0][1], s.size / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  }
}

/** Shows the preview at once and swaps in the full-size picture when it has loaded. */
function Pic({ layer, onSize, onFull }: { layer: Layer; onSize?: (w: number, h: number, full: boolean) => void; onFull?: (loaded: boolean) => void }) {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { setLoaded(false); onFull?.(false); }, [layer.full]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <img src={layer.preview} alt="" draggable={false} className="zs-img"
        onLoad={(e) => onSize?.(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight, false)} />
      <img src={layer.full} alt="" draggable={false} className="zs-img" style={{ opacity: loaded ? 1 : 0 }}
        onLoad={(e) => { setLoaded(true); onFull?.(true); onSize?.(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight, true); }} />
    </>
  );
}

function MaskLayer({ preview, strokes, setStrokes, brush, panning }: {
  preview: string; strokes: Stroke[]; setStrokes: (fn: (s: Stroke[]) => Stroke[]) => void; brush: number; panning: React.RefObject<boolean>;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [size, setSize] = useState<[number, number] | null>(null);
  useEffect(() => {
    const img = new Image();
    img.onload = () => setSize([img.naturalWidth, img.naturalHeight]);
    img.src = preview;
  }, [preview]);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !size) return;
    if (c.width !== size[0]) { c.width = size[0]; c.height = size[1]; }
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    drawStrokes(ctx, strokes, 'rgba(185, 90, 54, 0.6)');
  }, [strokes, size]);
  const point = (e: ReactPointerEvent<HTMLCanvasElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    const c = e.currentTarget;
    return [((e.clientX - r.left) / r.width) * c.width, ((e.clientY - r.top) / r.height) * c.height];
  };
  return (
    <canvas
      ref={canvas}
      className="rt-mask-canvas"
      onPointerDown={(e) => {
        if (panning.current || e.button !== 0) return; // let the stage move the picture
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        drawing.current = true;
        const c = e.currentTarget;
        const ratio = c.width / c.getBoundingClientRect().width;
        const p = point(e);
        setStrokes((s) => [...s, { size: brush * ratio, points: [p] }]);
      }}
      onPointerMove={(e) => {
        if (!drawing.current) return;
        const p = point(e);
        setStrokes((s) => {
          const last = s[s.length - 1];
          return [...s.slice(0, -1), { ...last, points: [...last.points, p] }];
        });
      }}
      onPointerUp={() => { drawing.current = false; }}
      onPointerCancel={() => { drawing.current = false; }}
    />
  );
}

export function ZoomStage({ after, before, mode, mask, afterLabel = 'After', beforeLabel = 'Before' }: Props) {
  const view = useRef<HTMLDivElement>(null);
  const [vp, setVp] = useState({ w: 0, h: 0 });
  const [dims, setDims] = useState<{ w: number; h: number; full: boolean } | null>(null);
  const [z, setZ] = useState({ s: 1, tx: 0, ty: 0, fit: true });
  const [split, setSplit] = useState(0.5);
  const [flip, setFlip] = useState(false);
  const [fullLoaded, setFullLoaded] = useState(false);
  const [grabbing, setGrabbing] = useState(false);
  const mouse = useRef<{ x: number; y: number } | null>(null);
  const spaceDown = useRef(false);
  const st = useRef({ z, vp, dims });
  st.current = { z, vp, dims };
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

  const fitScale = (v = st.current.vp, d = st.current.dims) => (d && v.w ? Math.min(v.w / d.w, v.h / d.h) : 1);
  const clamp = useCallback((s: number, tx: number, ty: number, v = st.current.vp, d = st.current.dims) => {
    if (!d) return { tx, ty };
    const w = d.w * s; const h = d.h * s;
    return {
      tx: w <= v.w ? (v.w - w) / 2 : Math.min(0, Math.max(v.w - w, tx)),
      ty: h <= v.h ? (v.h - h) / 2 : Math.min(0, Math.max(v.h - h, ty)),
    };
  }, []);
  const fitNow = useCallback((v = st.current.vp, d = st.current.dims) => {
    const s = fitScale(v, d);
    setZ({ s, ...clamp(s, 0, 0, v, d), fit: true });
  }, [clamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const zoomAt = useCallback((s1: number, px?: number, py?: number) => {
    const { z: cur, vp: v } = st.current;
    const minS = Math.min(fitScale(), 0.05);
    const s = Math.max(minS, Math.min(MAX_PCT / 100 / dpr, s1));
    const x = px ?? v.w / 2; const y = py ?? v.h / 2;
    const tx = x - ((x - cur.tx) * s) / cur.s;
    const ty = y - ((y - cur.ty) * s) / cur.s;
    setZ({ s, ...clamp(s, tx, ty), fit: false });
  }, [clamp, dpr]); // eslint-disable-line react-hooks/exhaustive-deps
  const pct = z.s * dpr * 100;
  const toPct = useCallback((p: number, px?: number, py?: number) => zoomAt(p / 100 / dpr, px, py), [zoomAt, dpr]);
  const step = useCallback((dir: 1 | -1) => {
    const cur = st.current.z.s * dpr * 100;
    const fitPct = fitScale() * dpr * 100;
    const m = mouse.current;
    if (dir > 0) {
      const next = STEPS.find((p) => p > cur + 0.5);
      if (next) toPct(next, m?.x, m?.y);
    } else {
      const prev = [...STEPS].reverse().find((p) => p < cur - 0.5);
      if (!prev || prev <= fitPct) fitNow(); else toPct(prev, m?.x, m?.y);
    }
  }, [toPct, fitNow, dpr]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle100 = useCallback(() => {
    const m = mouse.current;
    if (st.current.z.fit) toPct(100, m?.x, m?.y); else fitNow();
  }, [toPct, fitNow]);

  // The viewport's size; a fitted picture stays fitted.
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const v = { w: el.clientWidth, h: el.clientHeight };
      setVp(v);
      const { z: cur, dims: d } = st.current;
      if (cur.fit) fitNow(v, d); else setZ((zz) => ({ ...zz, ...clamp(zz.s, zz.tx, zz.ty, v, d) }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitNow, clamp]);

  // The picture's size: the preview first, then the full-size picture. The view keeps its place.
  const onSize = useCallback((w: number, h: number, full: boolean) => {
    const d = st.current.dims;
    if (d && d.full && !full) return;
    if (d && d.w === w && d.h === h) { if (full && !d.full) setDims({ w, h, full }); return; }
    const nd = { w, h, full };
    setDims(nd);
    const cur = st.current.z;
    if (!d || cur.fit) fitNow(st.current.vp, nd);
    else { const s = (cur.s * d.w) / w; setZ({ s, ...clamp(s, cur.tx, cur.ty, st.current.vp, nd), fit: false }); }
  }, [fitNow, clamp]);
  useEffect(() => { setDims((d) => (d ? { ...d, full: false } : d)); }, [after.full]);

  // Scroll (or pinch) to zoom where the pointer is.
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const f = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0022));
      const s1 = st.current.z.s * f;
      if (s1 <= fitScale() && f < 1) { fitNow(); return; }
      zoomAt(s1, e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt, fitNow]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard: ⌘+ ⌘− ⌘0 ⌘1, Z, + − 0 1 2 5, \ for before, arrows to move, Space to move while painting.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      // The physical key as well as the character, so the shortcuts work on any keyboard layout.
      const byCode: Record<string, string> = {
        Equal: '=', NumpadAdd: '+', Minus: '-', NumpadSubtract: '-', Digit0: '0', Numpad0: '0', Digit1: '1', Numpad1: '1',
        Digit2: '2', Digit5: '5', KeyZ: 'z', Backslash: '\\', Space: ' ',
      };
      const k = byCode[e.code] || e.key;
      let done = true;
      if (k === '=' || k === '+') step(1);
      else if (k === '-' || k === '_') step(-1);
      else if (k === '0') fitNow();
      else if (k === '1') toPct(100, mouse.current?.x, mouse.current?.y);
      else if (!mod && k === '2') toPct(200, mouse.current?.x, mouse.current?.y);
      else if (!mod && k === '5') toPct(50, mouse.current?.x, mouse.current?.y);
      else if (!mod && (k === 'z' || k === 'Z')) toggle100();
      else if (!mod && k === '\\' && before) setFlip((f) => !f);
      else if (!mod && k.startsWith('Arrow') && !st.current.z.fit) {
        const d = e.shiftKey ? 400 : 120;
        const { z: cur } = st.current;
        const dx = k === 'ArrowLeft' ? d : k === 'ArrowRight' ? -d : 0;
        const dy = k === 'ArrowUp' ? d : k === 'ArrowDown' ? -d : 0;
        setZ({ ...cur, ...clamp(cur.s, cur.tx + dx, cur.ty + dy) });
      } else if (!mod && k === ' ') spaceDown.current = true;
      else done = false;
      if (done) e.preventDefault();
    };
    const onUp = (e: KeyboardEvent) => { if (e.key === ' ') spaceDown.current = false; };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onUp);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onUp); };
  }, [step, fitNow, toPct, toggle100, clamp, before]);
  useEffect(() => { if (!before) setFlip(false); }, [before]);

  // Drag to move the picture.
  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, tx: z.tx, ty: z.ty };
    setGrabbing(true);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    mouse.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    const d = drag.current;
    if (!d) return;
    setZ((cur) => ({ ...cur, ...clamp(cur.s, d.tx + e.clientX - d.x, d.ty + e.clientY - d.y) }));
  };
  const endDrag = () => { drag.current = null; setGrabbing(false); };

  // Before/after divider, in screen space so it stays where you put it while zooming.
  const divDrag = useRef(false);
  const onDivider = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    divDrag.current = true;
  };
  const onDividerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!divDrag.current || !view.current) return;
    const r = view.current.getBoundingClientRect();
    setSplit(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  };

  const w = dims?.w || 1; const h = dims?.h || 1;
  const showCompare = mode === 'compare' && !!before && !flip;
  const showBeforeOnly = !!before && flip && mode !== 'mask';
  const clipX = Math.max(0, Math.min(w, (split * vp.w - z.tx) / z.s));
  const ready = !!dims;

  return (
    <div className="zs">
      <div
        ref={view}
        className={`zs-view${grabbing ? ' grabbing' : ''}${mode === 'mask' ? ' mask' : ''}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => { mouse.current = null; }}
        onDoubleClick={(e) => {
          if (mode === 'mask') return;
          const r = e.currentTarget.getBoundingClientRect();
          if (z.fit) toPct(100, e.clientX - r.left, e.clientY - r.top); else fitNow();
        }}
        tabIndex={0}
        aria-label="Photo. Scroll to zoom, drag to move."
      >
        <div className="zs-canvas" style={{ width: w, height: h, transform: `translate(${z.tx}px, ${z.ty}px) scale(${z.s})`, visibility: ready ? 'visible' : 'hidden' }}>
          {showCompare || showBeforeOnly ? (
            <div className="zs-layer"><Pic layer={before!} /></div>
          ) : null}
          <div className="zs-layer" style={{ display: showBeforeOnly ? 'none' : undefined, clipPath: showCompare ? `inset(0 0 0 ${clipX}px)` : undefined }}>
            <Pic layer={after} onSize={onSize} onFull={setFullLoaded} />
          </div>
          {mode === 'mask' && mask && !showBeforeOnly && (
            <MaskLayer preview={after.preview} strokes={mask.strokes} setStrokes={mask.setStrokes} brush={mask.brush} panning={spaceDown} />
          )}
        </div>
        {showCompare && (
          <>
            <div className="zs-divider" style={{ left: `${split * 100}%` }} onPointerDown={onDivider} onPointerMove={onDividerMove}
              onPointerUp={() => { divDrag.current = false; }} role="separator" aria-label="Before and after divider">
              <span className="zs-divider-knob" />
            </div>
            <span className="rt-compare-tag left">{beforeLabel}</span>
            <span className="rt-compare-tag right">{afterLabel}</span>
          </>
        )}
        {showBeforeOnly && <span className="rt-compare-tag left">{beforeLabel} · press \ for {afterLabel.toLowerCase()}</span>}
      </div>
      <div className="zs-bar">
        <div className="zs-zoom">
          <button type="button" className="btn secondary small zs-btn" onClick={() => step(-1)} aria-label="Zoom out" title="Zoom out (⌘− or −)">−</button>
          <span className="zs-pct" title={dims && !dims.full ? 'Loading the full-size picture' : undefined}>
            {z.fit ? `Fit · ${Math.round(pct)}%` : `${pct < 100 ? pct.toFixed(pct < 20 ? 1 : 0) : Math.round(pct)}%`}
          </span>
          <button type="button" className="btn secondary small zs-btn" onClick={() => step(1)} aria-label="Zoom in" title="Zoom in (⌘+ or +)">+</button>
          <button type="button" className={`btn secondary small zs-btn${z.fit ? ' on' : ''}`} onClick={() => fitNow()} title="Fit (⌘0 or 0)">Fit</button>
          <button type="button" className={`btn secondary small zs-btn${!z.fit && Math.abs(pct - 50) < 0.5 ? ' on' : ''}`} onClick={() => toPct(50)} title="50% (5)">50%</button>
          <button type="button" className={`btn secondary small zs-btn${!z.fit && Math.abs(pct - 100) < 0.5 ? ' on' : ''}`} onClick={() => toPct(100)} title="100%, one photo pixel per screen pixel (⌘1, 1 or Z)">100%</button>
          <button type="button" className={`btn secondary small zs-btn${!z.fit && Math.abs(pct - 200) < 0.5 ? ' on' : ''}`} onClick={() => toPct(200)} title="200% (2)">200%</button>
          {!fullLoaded && <span className="zs-hint">Loading full size…</span>}
        </div>
        <span className="zs-hint">
          Scroll to zoom · drag to move · Z 100% · ⌘+ ⌘− ⌘0{before ? ' · \\ before' : ''}{mode === 'mask' ? ' · hold Space to move' : ''}
        </span>
      </div>
    </div>
  );
}
