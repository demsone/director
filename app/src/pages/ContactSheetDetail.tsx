import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  api, fileUrl, formatDate,
  type Decision, type HistoryEntry, type ReviewPick, type Sheet, type SheetImage, type SheetReview, type Verdict,
} from '../api';
import { TopBar, Header, Tabs } from '../components/Shell';
import { Badge, Markdown, type BadgeColor } from '../components/Common';
import { Drawer } from '../components/QuickView';
import { Icon } from '../components/Icon';
import { Select } from '../components/Select';
import { RecordToolbar } from '../components/RecordParts';
import { sheetStatusBadge } from './ContactSheets';

type Tab = 'photos' | 'reviews' | 'brief';
type Filter = 'all' | Verdict | 'selected' | 'declined' | 'pending' | 'recheck';

const VERDICT_BADGE: Record<Verdict, { color: BadgeColor; label: string }> = {
  pick: { color: 'green', label: 'PICK' },
  maybe: { color: 'blue', label: 'MAYBE' },
  reject: { color: 'slate', label: 'REJECT' },
};
const DECISION_LABEL: Record<Decision, string> = { selected: 'Selected', declined: 'Declined', pending: 'Undecided' };

function VerdictBadge({ verdict }: { verdict?: Verdict | null }) {
  if (!verdict) return null;
  const b = VERDICT_BADGE[verdict];
  return <Badge color={b.color}>{b.label}</Badge>;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export default function ContactSheetDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const tab = (search.get('tab') as Tab) || 'photos';
  const setTab = (t: Tab) => setSearch(t === 'photos' ? {} : { tab: t }, { replace: true });

  const load = useCallback(() => {
    api.get<Sheet>(`/api/sheets/${id}`).then(setSheet).catch((e) => setError(e.message));
  }, [id]);
  useEffect(() => { load(); }, [load]);
  // Agents work in the background; refresh when the window regains focus.
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const review: SheetReview | null = useMemo(() => {
    const rs = sheet?.reviews || [];
    return rs.find((r) => r.id === reviewId) || rs[0] || null;
  }, [sheet, reviewId]);
  const pickFor = useCallback((imageId: string): ReviewPick | null => review?.picks.find((p) => p.imageId === imageId) || null, [review]);

  if (error) {
    return (
      <main className="main">
        <div className="page stack-36">
          <TopBar back={{ label: 'Back to contact sheets', onClick: () => navigate('/contact-sheets') }} />
          <div className="empty"><div className="output-status">Contact sheet unavailable</div><p>{error}</p></div>
        </div>
      </main>
    );
  }
  if (!sheet) return <main className="main"><div className="page"><TopBar /></div></main>;

  const images = sheet.images || [];
  const shown = images.filter((img) => {
    if (filter === 'all') return true;
    if (filter === 'recheck') return img.recheck;
    if (filter === 'selected' || filter === 'declined' || filter === 'pending') return img.decision === filter;
    return pickFor(img.id)?.verdict === filter;
  });
  const openIndex = shown.findIndex((i) => i.id === openId);
  const openImage = openIndex >= 0 ? shown[openIndex] : images.find((i) => i.id === openId) || null;
  const status = sheetStatusBadge(sheet.status);
  const approved = sheet.status === 'approved';

  const scan = async () => {
    setBusy('scan');
    try {
      const s = await api.post<Sheet>(`/api/sheets/${sheet.id}/scan`);
      setSheet(s);
      const sc = s.scan!;
      setNotice(sc.added ? `Added ${plural(sc.added, 'photo')}.` : 'No new photos in the folder.');
      if (sc.failed.length) setNotice((n) => `${n} Could not read: ${sc.failed.join(', ')}.`);
    } catch (e) { setNotice((e as Error).message); }
    setBusy('');
  };

  const decide = async (img: SheetImage, patch: Partial<Pick<SheetImage, 'decision' | 'note' | 'recheck' | 'recheckNote'>>) => {
    setSheet(await api.patch<Sheet>(`/api/sheets/${sheet.id}/images/${img.id}`, patch));
  };

  const acceptAgent = async () => {
    if (!review) return;
    const todo = images.filter((img) => img.decision === 'pending' && pickFor(img.id) && pickFor(img.id)!.verdict !== 'maybe');
    if (!todo.length) { setNotice('Nothing to apply: every pick and reject already has your decision.'); return; }
    if (!window.confirm(`Apply ${review.agent}'s verdicts to ${plural(todo.length, 'undecided photo')}? Picks become Selected and rejects become Declined. Maybes stay undecided.`)) return;
    setBusy('accept');
    let s = sheet;
    for (const img of todo) {
      s = await api.patch<Sheet>(`/api/sheets/${sheet.id}/images/${img.id}`, { decision: pickFor(img.id)!.verdict === 'pick' ? 'selected' : 'declined' });
    }
    setSheet(s);
    setBusy('');
  };

  const toggleFix = async (pick: ReviewPick, index: number, done: boolean) => {
    setSheet(await api.patch<Sheet>(`/api/reviews/${pick.reviewId}/picks/${pick.imageId}/fixes/${index}`, { done }));
  };

  const rename = async (title: string | null) => {
    setEditingTitle(false);
    if (title && title !== sheet.title) setSheet(await api.patch<Sheet>(`/api/sheets/${sheet.id}`, { title }));
  };

  const remove = async () => {
    if (!window.confirm(`Delete the contact sheet “${sheet.title}” from Director? Its reviews and decisions are removed. The photos on disk are not touched.`)) return;
    await api.del(`/api/sheets/${sheet.id}`);
    navigate('/contact-sheets', { replace: true });
  };

  const reopen = async () => setSheet(await api.post<Sheet>(`/api/sheets/${sheet.id}/reopen`));

  const counts = {
    selected: images.filter((i) => i.decision === 'selected').length,
    declined: images.filter((i) => i.decision === 'declined').length,
    pending: images.filter((i) => i.decision === 'pending').length,
  };
  const filterOptions: { value: Filter; label: string }[] = [
    { value: 'all', label: `All photos (${images.length})` },
    ...(review ? (['pick', 'maybe', 'reject'] as Verdict[]).map((v) => ({ value: v as Filter, label: `${review.agent}: ${v} (${review.picks.filter((p) => p.verdict === v).length})` })) : []),
    { value: 'selected', label: `Selected (${counts.selected})` },
    { value: 'declined', label: `Declined (${counts.declined})` },
    { value: 'pending', label: `Undecided (${counts.pending})` },
    { value: 'recheck', label: `Waiting for re-check (${images.filter((i) => i.recheck).length})` },
  ];

  return (
    <main className="main">
      <div className="page stack-36">
        <TopBar back={{ label: 'Back to contact sheets', onClick: () => navigate('/contact-sheets') }} />
        <Header
          breadcrumb={`Director / Contact Sheets / ${sheet.collection}`}
          title={editingTitle
            ? <input className="h2-input" defaultValue={sheet.title} autoFocus aria-label="Title" onBlur={(e) => rename(e.target.value.trim() || null)} onKeyDown={(e) => { if (e.key === 'Enter') rename((e.target as HTMLInputElement).value.trim() || null); if (e.key === 'Escape') setEditingTitle(false); }} />
            : sheet.title}
          top
          tools={<RecordToolbar favourite={false} onEdit={() => setEditingTitle(true)} onFavourite={() => {}} onDelete={remove} hideFavourite />}
        />
        <div className="sheet-bar">
          <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
            <Badge color={status.color}>{status.label}</Badge>
            <span className="sheet-meta">
              {plural(images.length, 'photo')} · {counts.selected} selected · {counts.declined} declined · {counts.pending} undecided
              {sheet.approvedAt ? ` · approved ${formatDate(sheet.approvedAt)}` : ''}
            </span>
          </div>
          <div className="row gap-8">
            <button type="button" className="btn secondary small" onClick={() => api.post(`/api/sheets/${sheet.id}/reveal`)}>Show in Finder</button>
            <button type="button" className="btn secondary small" onClick={scan} disabled={busy === 'scan'}>{busy === 'scan' ? 'Scanning…' : 'Scan folder'}</button>
            {approved
              ? <button type="button" className="btn small" onClick={reopen}>Reopen sheet</button>
              : <button type="button" className="btn small" onClick={() => setApproving(true)} disabled={!counts.selected}>Approve selection</button>}
          </div>
        </div>
        {notice && <div className="test-result" style={{ marginTop: -16 }}><Icon name="status-active" size={14} /><span>{notice}</span></div>}

        <div className="page" style={{ gap: 28 }}>
          <Tabs<Tab>
            tabs={[{ id: 'photos', label: 'Photos' }, { id: 'reviews', label: `Reviews (${sheet.reviews?.length || 0})` }, { id: 'brief', label: 'Brief & agents' }]}
            value={tab}
            onChange={setTab}
          />

          {tab === 'photos' && (
            images.length === 0 ? (
              <div className="empty">
                <div className="output-status">No photos yet</div>
                <p>Put photos in {sheet.folderPath} and use Scan folder.</p>
              </div>
            ) : (
              <div className="page" style={{ gap: 20 }}>
                <div className="sheet-tools">
                  <div style={{ width: 280 }}>
                    <Select value={filter} size="h40" primaryText options={filterOptions} onChange={(v) => setFilter(v as Filter)} ariaLabel="Show" />
                  </div>
                  {(sheet.reviews?.length || 0) > 1 && (
                    <div style={{ width: 280 }}>
                      <Select
                        value={review?.id || ''}
                        size="h40"
                        primaryText
                        options={(sheet.reviews || []).map((r) => ({ value: r.id, label: `${r.agent} · ${formatDate(r.createdAt)}` }))}
                        onChange={setReviewId}
                        ariaLabel="Review shown"
                      />
                    </div>
                  )}
                  <div className="spacer" />
                  {review && !approved && (
                    <button type="button" className="btn secondary small" onClick={acceptAgent} disabled={busy === 'accept'}>Apply {review.agent}'s verdicts</button>
                  )}
                </div>
                {!review && (
                  <p className="help">No agent has reviewed this sheet yet. See Brief &amp; agents for how to ask one.</p>
                )}
                <div className="sheet-grid">
                  {shown.map((img) => {
                    const pick = pickFor(img.id);
                    return (
                      <button
                        key={img.id}
                        type="button"
                        className={`sheet-thumb ${img.decision}${openId === img.id ? ' active' : ''}`}
                        title={img.filename}
                        onClick={() => setOpenId(img.id)}
                      >
                        <span className="sheet-thumb-image">
                          <img src={fileUrl(img.fileId)} alt={img.filename} loading="lazy" />
                        </span>
                        <span className="sheet-thumb-caption">
                          <span className="sheet-thumb-name">{img.filename}</span>
                          <span className="row gap-8">
                            <VerdictBadge verdict={pick?.verdict} />
                            {img.decision !== 'pending' && <Badge color={img.decision === 'selected' ? 'orange' : 'slate'}>{DECISION_LABEL[img.decision]}</Badge>}
                            {img.recheck && <Badge color="pink">RE-CHECK</Badge>}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )
          )}

          {tab === 'reviews' && <ReviewsTab sheet={sheet} onOpen={(imageId, rid) => { setReviewId(rid); setTab('photos'); setOpenId(imageId); }} />}
          {tab === 'brief' && <BriefTab sheet={sheet} onSaved={setSheet} />}
        </div>
      </div>

      {openImage && (
        <PhotoDrawer
          key={openImage.id}
          sheet={sheet}
          image={openImage}
          pick={pickFor(openImage.id)}
          review={review}
          onClose={() => setOpenId(null)}
          onPrev={openIndex > 0 ? () => setOpenId(shown[openIndex - 1].id) : undefined}
          onNext={openIndex >= 0 && openIndex < shown.length - 1 ? () => setOpenId(shown[openIndex + 1].id) : undefined}
          onDecide={(patch) => decide(openImage, patch)}
          onToggleFix={toggleFix}
        />
      )}
      {approving && (
        <ApproveModal sheet={sheet} counts={counts} onClose={() => setApproving(false)} onDone={(s) => {
          setSheet(s);
          setApproving(false);
          const a = s.approval!;
          setNotice(`Approved ${plural(a.selected, 'photo')}.${a.copied.length ? ` Copied ${a.copied.length} to Selects.` : ''}${a.skipped.length ? ` Not copied: ${a.skipped.join(', ')}.` : ''}`);
        }} />
      )}
    </main>
  );
}

function PhotoDrawer({ sheet, image, pick, review, onClose, onPrev, onNext, onDecide, onToggleFix }: {
  sheet: Sheet; image: SheetImage; pick: ReviewPick | null; review: SheetReview | null;
  onClose: () => void; onPrev?: () => void; onNext?: () => void;
  onDecide: (patch: Partial<Pick<SheetImage, 'decision' | 'note' | 'recheck' | 'recheckNote'>>) => Promise<void>;
  onToggleFix: (pick: ReviewPick, index: number, done: boolean) => Promise<void>;
}) {
  const [note, setNote] = useState(image.note);
  const [recheckNote, setRecheckNote] = useState(image.recheckNote);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const checks = (sheet.checks || []).filter((c) => c.imageId === image.id);
  const otherReviews = (sheet.reviews || []).filter((r) => r.id !== review?.id)
    .map((r) => ({ r, p: r.picks.find((p) => p.imageId === image.id) })).filter((x) => x.p);

  useEffect(() => {
    api.get<HistoryEntry[]>(`/api/sheets/${sheet.id}/images/${image.id}/history`).then(setHistory).catch(() => setHistory([]));
  }, [sheet.id, image.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('textarea, input')) return;
      if (e.key === 'ArrowLeft' && onPrev) onPrev();
      if (e.key === 'ArrowRight' && onNext) onNext();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onPrev, onNext]);

  return (
    <Drawer onClose={onClose} labelledBy="pd-title">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="row gap-8">
          <button type="button" className="icon-btn" onClick={onPrev} disabled={!onPrev} aria-label="Previous photo"><Icon name="arrow-left" size={16} /></button>
          <button type="button" className="icon-btn" onClick={onNext} disabled={!onNext} aria-label="Next photo"><Icon name="arrow-right" size={16} /></button>
        </div>
        <button type="button" className="drawer-close" onClick={onClose} aria-label="Close"><Icon name="button-close" size={19} /></button>
      </div>
      <a href={fileUrl(image.fileId, false)} target="_blank" rel="noreferrer" title="Open the original">
        <img className="drawer-image sheet-drawer-image" src={fileUrl(image.fileId)} alt={image.filename} />
      </a>
      <div className="drawer-head" style={{ paddingBottom: 8 }}>
        <h2 id="pd-title" className="drawer-title h3">{image.filename}</h2>
        {image.missing && <div className="form-error">The original is not at {image.path}. Is the drive connected?</div>}
      </div>
      <div className="drawer-body">
        <div className="sheet-decide">
          <span className="form-label">Your decision</span>
          <div className="row gap-8">
            {(['selected', 'declined', 'pending'] as Decision[]).map((d) => (
              <button key={d} type="button" className={`btn small${image.decision === d ? '' : ' secondary'}`} aria-pressed={image.decision === d} onClick={() => onDecide({ decision: d })}>
                {d === 'selected' ? 'Select' : d === 'declined' ? 'Decline' : 'Undecided'}
              </button>
            ))}
          </div>
          <textarea className="textarea" rows={2} value={note} placeholder="Your note (optional)" aria-label="Your note"
            onChange={(e) => setNote(e.target.value)} onBlur={() => { if (note !== image.note) onDecide({ note }); }} />
        </div>

        {pick ? (
          <div className="sheet-section">
            <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
              <span className="form-label">{review?.agent}{review?.model ? ` · ${review.model}` : ''} · {formatDate(review?.createdAt)}</span>
              <VerdictBadge verdict={pick.verdict} />
            </div>
            <p className="sheet-text">{pick.reason}</p>
            {pick.collectionFit && <p className="sheet-text"><strong>Collection fit.</strong> {pick.collectionFit}</p>}
            {(pick.maxPrintSize || pick.paper) && (
              <p className="sheet-text">
                {pick.maxPrintSize && <><strong>Largest print:</strong> {pick.maxPrintSize}</>}
                {pick.maxPrintSize && pick.paper && ' · '}
                {pick.paper && <><strong>Paper:</strong> {pick.paper}</>}
              </p>
            )}
            {pick.fixes.length > 0 && (
              <div className="sheet-fixes">
                <span className="form-label">Before printing</span>
                {pick.fixes.map((f, i) => (
                  <label key={i} className="check sheet-fix">
                    <input type="checkbox" checked={f.done} onChange={(e) => onToggleFix(pick, i, e.target.checked)} />
                    <span className={f.done ? 'done' : ''}>{f.text}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="help">{review ? `${review.agent}'s review has no entry for this photo.` : 'Not reviewed yet.'}</p>
        )}

        {otherReviews.length > 0 && (
          <div className="sheet-section">
            <span className="form-label">Other reviews on this sheet</span>
            {otherReviews.map(({ r, p }) => (
              <div key={r.id} className="sheet-history-item">
                <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
                  <span className="sheet-history-source">{r.agent} · {formatDate(r.createdAt)}</span>
                  <VerdictBadge verdict={p!.verdict} />
                </div>
                <p className="sheet-text">{p!.reason}</p>
              </div>
            ))}
          </div>
        )}

        <div className="sheet-section">
          <span className="form-label">Re-check after editing</span>
          {checks.map((c) => (
            <div key={c.id} className="sheet-history-item">
              <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
                <span className="sheet-history-source">{c.agent} · {formatDate(c.createdAt)}</span>
                <Badge color={c.verdict === 'ready' ? 'green' : 'pink'}>{c.verdict === 'ready' ? 'READY' : 'NEEDS WORK'}</Badge>
              </div>
              <p className="sheet-text">{c.notes}</p>
            </div>
          ))}
          {image.recheck ? (
            <div className="row gap-8">
              <Badge color="pink">WAITING FOR AN AGENT</Badge>
              <button type="button" className="btn secondary small" onClick={() => onDecide({ recheck: false })}>Cancel request</button>
            </div>
          ) : (
            <>
              <textarea className="textarea" rows={2} value={recheckNote} placeholder="What you changed (the agent reads this)" aria-label="Re-check note"
                onChange={(e) => setRecheckNote(e.target.value)} />
              <div>
                <button type="button" className="btn secondary small" onClick={() => onDecide({ recheck: true, recheckNote })}>Ask for a re-check</button>
              </div>
              <p className="help">Save your edit over the same file first. The agent looks at the photo again and says whether it is ready to print.</p>
            </>
          )}
        </div>

        <div className="sheet-section">
          <span className="form-label">Earlier notes</span>
          {history === null && <p className="help">Loading…</p>}
          {history && history.length === 0 && <p className="help">Nothing else on record for this photo.</p>}
          {history?.map((h, i) => <HistoryItem key={i} entry={h} />)}
        </div>
      </div>
    </Drawer>
  );
}

function HistoryItem({ entry }: { entry: HistoryEntry }) {
  const [open, setOpen] = useState(false);
  const long = entry.text.length > 420;
  const text = open || !long ? entry.text : entry.text.slice(0, 420).trimEnd() + '…';
  return (
    <div className="sheet-history-item">
      <div className="row gap-8" style={{ justifyContent: 'space-between' }}>
        <span className="sheet-history-source">{entry.source} · {entry.date}{entry.kind ? ` · ${entry.kind}` : ''}</span>
        {entry.verdict && <Badge color="slate">{entry.verdict}</Badge>}
      </div>
      {entry.title && <span className="sheet-history-title">{entry.title}</span>}
      <div className="sheet-text output-text"><Markdown text={text} /></div>
      {long && <button type="button" className="see-all" style={{ alignSelf: 'flex-start' }} onClick={() => setOpen((o) => !o)}>{open ? 'Show less' : 'Show all'}</button>}
    </div>
  );
}

function ReviewsTab({ sheet, onOpen }: { sheet: Sheet; onOpen: (imageId: string, reviewId: string) => void }) {
  const reviews = sheet.reviews || [];
  const images = new Map((sheet.images || []).map((i) => [i.id, i]));
  if (!reviews.length) {
    return (
      <div className="empty">
        <div className="output-status">No reviews yet</div>
        <p>Ask an agent to review this sheet. See Brief &amp; agents.</p>
      </div>
    );
  }
  const order: Verdict[] = ['pick', 'maybe', 'reject'];
  return (
    <div className="page" style={{ gap: 40 }}>
      {reviews.map((r) => (
        <div key={r.id} className="sheet-review">
          <div className="row gap-8" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <h2 className="h5">{r.agent}{r.model ? <span className="muted"> · {r.model}</span> : null}</h2>
            <span className="sheet-meta">{formatDate(r.createdAt)} · {order.map((v) => `${r.picks.filter((p) => p.verdict === v).length} ${v}`).join(' · ')}</span>
          </div>
          {r.summary && <p className="sheet-text">{r.summary}</p>}
          <div className="sheet-review-list">
            {[...r.picks].sort((a, b) => order.indexOf(a.verdict) - order.indexOf(b.verdict)).map((p) => {
              const img = images.get(p.imageId);
              if (!img) return null;
              return (
                <button key={p.imageId} type="button" className="sheet-review-row" onClick={() => onOpen(p.imageId, r.id)}>
                  <img src={fileUrl(img.fileId)} alt="" loading="lazy" />
                  <span className="sheet-review-body">
                    <span className="row gap-8"><VerdictBadge verdict={p.verdict} /><span className="sheet-history-source">{img.filename}</span></span>
                    <span className="sheet-text">{p.reason}</span>
                    {p.fixes.length > 0 && <span className="sheet-history-source">{plural(p.fixes.length, 'fix')} · {p.fixes.filter((f) => f.done).length} done{p.maxPrintSize ? ` · up to ${p.maxPrintSize}` : ''}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function BriefTab({ sheet, onSaved }: { sheet: Sheet; onSaved: (s: Sheet) => void }) {
  const [brief, setBrief] = useState(sheet.brief);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const ask = `Use Director to review the contact sheet “${sheet.title}” (sheet_id ${sheet.id}) for the ${sheet.collection} collection. Read the shop context first, look at every photo and compare with the collection's Selects, then submit your review.`;
  const save = async () => {
    onSaved(await api.patch<Sheet>(`/api/sheets/${sheet.id}`, { brief }));
    setSaved(true);
    setTimeout(() => setSaved(false), 1600);
  };
  return (
    <div className="page" style={{ gap: 32, maxWidth: 776 }}>
      <div className="modal-field">
        <span className="field-label-lg">Sheet brief</span>
        <p className="help">What this sheet is for. The agent reads it together with the shop brief from Settings → Contact Sheets.</p>
        <textarea className="textarea" rows={6} value={brief} placeholder="e.g. Night work from Melbourne for City Phosphor. Looking for one strong tram image." onChange={(e) => setBrief(e.target.value)} />
        <div><button type="button" className="btn" style={{ minWidth: 140 }} onClick={save} disabled={brief === sheet.brief}>{saved ? 'Saved' : 'Save brief'}</button></div>
      </div>
      <div className="modal-field">
        <span className="field-label-lg">Ask an agent</span>
        <p className="help">Paste this into Claude, Codex or Ateliar once the agent is connected to Director (Settings → Contact Sheets).</p>
        <div className="output-box auto"><div className="output-text">{ask}</div></div>
        <div>
          <button type="button" className="btn secondary small" onClick={() => { navigator.clipboard.writeText(ask); setCopied(true); setTimeout(() => setCopied(false), 1600); }}>
            {copied ? 'Copied' : 'Copy request'}
          </button>
        </div>
      </div>
      <div className="modal-field">
        <span className="field-label-lg">Folder</span>
        <div className="mono-13 path-box">{sheet.folderPath}</div>
      </div>
    </div>
  );
}

function ApproveModal({ sheet, counts, onClose, onDone }: {
  sheet: Sheet; counts: { selected: number; declined: number; pending: number }; onClose: () => void; onDone: (s: Sheet) => void;
}) {
  const [copy, setCopy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const go = async () => {
    setBusy(true);
    try { onDone(await api.post<Sheet>(`/api/sheets/${sheet.id}/approve`, { copyToSelects: copy })); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ap-title">
        <h2 id="ap-title" className="modal-title">Approve selection</h2>
        <div className="modal-fields">
          <p className="sheet-text">
            {plural(counts.selected, 'photo')} selected for {sheet.collection}.
            {counts.declined ? ` ${counts.declined} declined.` : ''}
            {counts.pending ? ` ${counts.pending} still undecided; they stay on the sheet and are not approved.` : ''}
          </p>
          <label className="check" style={{ textTransform: 'none' }}>
            <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} />
            <span>Copy the selected originals into {sheet.collection}/Selects</span>
          </label>
          <p className="help">Copies only. Originals stay where they are, and nothing in Selects is overwritten. Nothing is deleted.</p>
          {error && <div className="form-error">{error}</div>}
          <div className="modal-actions">
            <button type="button" className="btn cancel" onClick={onClose}>Cancel</button>
            <button type="button" className="btn" onClick={go} disabled={busy}>{busy ? 'Approving…' : 'Approve'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
