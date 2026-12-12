import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, fileUrl, formatDate, type Sheet, type ShopInfo } from '../api';
import { TopBar, Header } from '../components/Shell';
import { Badge, type BadgeColor } from '../components/Common';
import { Select } from '../components/Select';

export const sheetStatusBadge = (s: Sheet['status']): { color: BadgeColor; label: string } =>
  ({ open: { color: 'slate', label: 'NOT REVIEWED' }, reviewed: { color: 'blue', label: 'REVIEWED' }, approved: { color: 'green', label: 'APPROVED' } } as const)[s];

function SheetCard({ sheet }: { sheet: Sheet }) {
  const navigate = useNavigate();
  const status = sheetStatusBadge(sheet.status);
  const open = () => navigate(`/contact-sheets/${sheet.id}`);
  return (
    <div className="card sheet-card">
      <button type="button" className="sheet-cover" onClick={open} aria-label={`Open ${sheet.title}`}>
        {sheet.coverFileId ? <img src={fileUrl(sheet.coverFileId)} alt="" loading="lazy" /> : <span className="muted">No photos yet</span>}
      </button>
      <div className="card-head">
        <h3 className="card-title">{sheet.title}</h3>
      </div>
      <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
        <Badge color={status.color}>{status.label}</Badge>
        <Badge color="salmon">{sheet.collection}</Badge>
        {sheet.recheckCount > 0 && <Badge color="pink">{sheet.recheckCount} RE-CHECK</Badge>}
      </div>
      <p className="card-desc l2">
        {sheet.photoCount} photo{sheet.photoCount === 1 ? '' : 's'} · {sheet.reviewCount} review{sheet.reviewCount === 1 ? '' : 's'} · {sheet.selectedCount} selected
        <br />Updated {formatDate(sheet.updatedAt)}
      </p>
      <div>
        <button type="button" className="btn small" style={{ width: 121, padding: 0 }} onClick={open}>Open sheet</button>
      </div>
    </div>
  );
}

function NewSheetModal({ shop, onClose, onCreated }: { shop: ShopInfo; onClose: () => void; onCreated: (s: Sheet) => void }) {
  const [title, setTitle] = useState('');
  const [collection, setCollection] = useState(shop.collections[0]?.name || '');
  const [folder, setFolder] = useState<string | null>(null);
  const [brief, setBrief] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const col = shop.collections.find((c) => c.name === collection);
  const defaultFolder = col ? `${col.path}/Contact-Sheets/${title.trim() || '<title>'}` : '';

  const choose = async () => {
    try {
      const r = await api.post<{ path: string | null }>('/api/folders/pick', { prompt: 'Choose the folder with the photos for this contact sheet' });
      if (r.path) setFolder(r.path);
    } catch (e) { setError((e as Error).message); }
  };

  const save = async () => {
    if (!title.trim()) { setError('A contact sheet needs a title.'); return; }
    setSaving(true);
    try {
      const s = await api.post<Sheet>('/api/sheets', { title: title.trim(), collection, folderPath: folder, brief });
      onCreated(s);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ns-title">
        <h2 id="ns-title" className="modal-title">New contact sheet</h2>
        <div className="modal-fields">
          <div className="modal-field">
            <label className="form-label regular trim" htmlFor="ns-name">Title</label>
            <input id="ns-name" ref={ref} className="input" value={title} placeholder="e.g. Melbourne rain, Oct 2026"
              onChange={(e) => { setTitle(e.target.value); setError(''); }} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} />
          </div>
          <div className="modal-field">
            <span className="form-label regular trim">Collection</span>
            <Select value={collection} size="h40" primaryText options={shop.collections.map((c) => ({ value: c.name, label: c.name }))} onChange={setCollection} ariaLabel="Collection" />
          </div>
          <div className="modal-field">
            <span className="form-label regular trim">Photos folder</span>
            <div className="mono-13 path-box">{folder || defaultFolder}</div>
            <p className="help">
              {folder ? 'Director links the photos in this folder where they are. Nothing is copied or moved.'
                : 'Director creates this folder. Put the photos in it, then use Scan folder. Nothing is copied or moved.'}
            </p>
            <div className="row gap-8">
              <button type="button" className="btn secondary small" onClick={choose}>Choose another folder…</button>
              {folder && <button type="button" className="btn secondary small" onClick={() => setFolder(null)}>Use the default</button>}
            </div>
          </div>
          <div className="modal-field">
            <label className="form-label regular trim" htmlFor="ns-brief">Brief for the agent (optional)</label>
            <textarea id="ns-brief" className="textarea" rows={4} value={brief} placeholder="What this sheet is for, what to look out for."
              onChange={(e) => setBrief(e.target.value)} />
          </div>
          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn cancel" onClick={onClose}>Cancel</button>
            <button type="button" className="btn" onClick={save} disabled={saving}>{saving ? 'Creating…' : 'Create'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ContactSheets() {
  const navigate = useNavigate();
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [shop, setShop] = useState<ShopInfo | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    api.get<Sheet[]>('/api/sheets').then(setSheets);
    api.get<ShopInfo>('/api/shop').then(setShop);
  }, []);

  const ready = !!shop?.ok && shop.collections.length > 0;

  return (
    <main className="main">
      <div className="page stack-36">
        <TopBar back={{ label: 'Back to previous', onClick: () => navigate(-1) }} />
        <Header
          breadcrumb="Director / Contact Sheets"
          title="Contact Sheets"
          subtitle="Choose photos for the shop. An agent reviews a sheet over Director's agent connection; you make the final call."
          tools={<button type="button" className="btn" style={{ minWidth: 140 }} disabled={!ready} onClick={() => setCreating(true)}>New contact sheet</button>}
        />
        {shop && !ready && (
          <div className="empty">
            <div className="output-status">Shop folder not set</div>
            <p>Set the shop folder in Settings → Contact Sheets. Director looks for Collections/&lt;collection&gt;/Selects inside it.</p>
            <div><button type="button" className="btn small" onClick={() => navigate('/settings/contact-sheets')}>Open settings</button></div>
          </div>
        )}
        {ready && sheets && sheets.length === 0 && (
          <div className="empty">
            <div className="output-status">No contact sheets yet</div>
            <p>Create a contact sheet, put the photos in its folder and ask an agent to review it.</p>
          </div>
        )}
        {sheets && sheets.length > 0 && (
          <div className="card-grid">
            {sheets.map((s) => <SheetCard key={s.id} sheet={s} />)}
          </div>
        )}
      </div>
      {creating && shop && (
        <NewSheetModal shop={shop} onClose={() => setCreating(false)} onCreated={(s) => navigate(`/contact-sheets/${s.id}`)} />
      )}
    </main>
  );
}
