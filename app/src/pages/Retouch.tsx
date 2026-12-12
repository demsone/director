import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, fileUrl, formatDate, pickFromFinder, type RetouchPhoto } from '../api';
import { TopBar, Header } from '../components/Shell';
import { Badge } from '../components/Common';

function PhotoCard({ photo, onRemove }: { photo: RetouchPhoto; onRemove: () => void }) {
  const navigate = useNavigate();
  const open = () => navigate(`/retouch/${photo.id}`);
  return (
    <div className="card sheet-card">
      <button type="button" className="sheet-cover" onClick={open} aria-label={`Open ${photo.title}`}>
        <img src={fileUrl(photo.latestFileId || photo.fileId)} alt="" loading="lazy" />
      </button>
      <div className="card-head">
        <h3 className="card-title">{photo.title}</h3>
      </div>
      <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
        <Badge color={photo.versionCount ? 'green' : 'slate'}>{photo.versionCount ? `${photo.versionCount} FIX${photo.versionCount === 1 ? '' : 'ES'}` : 'NOT FIXED YET'}</Badge>
        {photo.missing && <Badge color="salmon">ORIGINAL MISSING</Badge>}
      </div>
      <p className="card-desc l2">
        {photo.filename}
        <br />Updated {formatDate(photo.updatedAt)}
      </p>
      <div className="row gap-8">
        <button type="button" className="btn small" style={{ width: 121, padding: 0 }} onClick={open}>Open</button>
        <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={onRemove}>Remove…</button>
      </div>
    </div>
  );
}

export default function Retouch() {
  const navigate = useNavigate();
  const [photos, setPhotos] = useState<RetouchPhoto[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);

  const load = () => api.get<RetouchPhoto[]>('/api/retouch/photos').then(setPhotos).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  const add = async () => {
    setAdding(true);
    setError('');
    try {
      const files = await pickFromFinder(true);
      if (files.length) {
        const added = await api.post<RetouchPhoto[]>('/api/retouch/photos', { fileIds: files.map((f) => f.id) });
        if (added.length === 1) navigate(`/retouch/${added[0].id}`);
        else load();
      }
    } catch (e) { setError((e as Error).message); }
    setAdding(false);
  };

  const remove = async (p: RetouchPhoto) => {
    const fixes = p.versionCount ? ` Its ${p.versionCount} fixed version${p.versionCount === 1 ? '' : 's'} in Director's data folder are deleted too; copies you saved next to the original stay.` : '';
    if (!window.confirm(`Remove "${p.title}" from Retouch? The original photo is not touched.${fixes}`)) return;
    await api.del(`/api/retouch/photos/${p.id}`);
    load();
  };

  return (
    <main className="main">
      <div className="page stack-36">
        <TopBar back={{ label: 'Back to previous', onClick: () => navigate(-1) }} />
        <Header
          breadcrumb="Director / Retouch"
          title="Retouch"
          subtitle="A darkroom for fixing a photograph: soft focus, a stray mark, low resolution. Every fix keeps the picture and changes only what you ask. Originals are never changed."
          tools={<button type="button" className="btn" style={{ minWidth: 140 }} disabled={adding} onClick={add}>{adding ? 'Choosing…' : 'Add photos…'}</button>}
        />
        {error && <div className="form-error">{error}</div>}
        {photos && photos.length === 0 && (
          <div className="empty">
            <div className="output-status">No photos yet</div>
            <p>Add a photo from Finder. It stays where it is; each fix is saved as a new version you can compare, keep or save next to the original.</p>
            <div><button type="button" className="btn small" style={{ padding: '0 14px' }} onClick={add}>Add photos…</button></div>
          </div>
        )}
        {photos && photos.length > 0 && (
          <div className="card-grid">
            {photos.map((p) => <PhotoCard key={p.id} photo={p} onRemove={() => remove(p)} />)}
          </div>
        )}
      </div>
    </main>
  );
}
