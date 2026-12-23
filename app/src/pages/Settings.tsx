import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useApp } from '../store';
import { api, formatBytes, formatDate, type AgentToken, type ShopInfo, type StorageInfo, type ImageServiceSettings, type LoggedResponse } from '../api';
import { TopBar, Header } from '../components/Shell';
import { Select, type Option } from '../components/Select';
import { Icon } from '../components/Icon';

const SECTIONS = [
  { id: 'models', label: 'Model' },
  { id: 'personalisation', label: 'Personalisation' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'contact-sheets', label: 'Contact Sheets' },
  { id: 'image-services', label: 'Image Services' },
  { id: 'prompts', label: 'Prompts' },
  { id: 'storage', label: 'Storage' },
  { id: 'keyboard', label: 'Keyboard' },
];

export const ACCENTS = ['#B95A36', '#F077AF', '#7FA0B2', '#6DA1D5', '#28B8A6', '#343434'];

function Row({ title, caption, children, top }: { title: string; caption: string; children: ReactNode; top?: boolean }) {
  return (
    <div className={`settings-row${top ? ' top' : ''}`}>
      <div className="settings-caption">
        <b>{title}</b>
        <span>{caption}</span>
      </div>
      <div className="settings-control">{children}</div>
    </div>
  );
}

function Section({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <div className="settings-box">
      <div className="settings-head">
        <h2 className="h4">{title}</h2>
        {desc && <p className="settings-desc">{desc}</p>}
      </div>
      <div className="settings-list">{children}</div>
    </div>
  );
}

export default function Settings() {
  const { section = 'models' } = useParams();
  const navigate = useNavigate();
  return (
    <main className="main">
      <div className="page" style={{ gap: 20 }}>
        <TopBar />
        <Header breadcrumb="Director / Settings" title="Settings" subtitle="Local model, storage, appearance, shortcuts, and app information." />
        <div className="settings" style={{ marginTop: 20 }}>
          <nav className="subnav">
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`subnav-item${s.id === section ? ' active' : ''}`}
                onClick={() => navigate(s.id === 'prompts' ? '/prompts' : `/settings/${s.id}`)}
              >
                {s.label}
              </button>
            ))}
          </nav>
          {section === 'models' && <div className="settings-box"><ModelsSection /><ResponseLog /></div>}
          {section === 'personalisation' && <PersonalisationSection />}
          {section === 'appearance' && <AppearanceSection />}
          {section === 'contact-sheets' && <ContactSheetsSection />}
          {section === 'image-services' && <ImageServicesSection />}
          {section === 'storage' && <StorageSection />}
          {section === 'keyboard' && <KeyboardSection />}
        </div>
      </div>
    </main>
  );
}

function ModelsSection() {
  const { settings, updateSettings, refreshStatus } = useApp();
  const [endpoint, setEndpoint] = useState(settings?.endpoint || '');
  const [models, setModels] = useState<string[]>([]);
  const [loadError, setLoadError] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [chatgptModels, setChatgptModels] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    api.get<{ models: { id: string; name: string }[] }>('/api/chatgpt/models').then((r) => setChatgptModels(r.models)).catch(() => setChatgptModels([]));
  }, []);

  useEffect(() => { if (settings) setEndpoint(settings.endpoint); }, [settings?.endpoint]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!settings) return;
    api.get<{ models: string[] }>(`/api/models?endpoint=${encodeURIComponent(settings.endpoint)}`)
      .then((r) => { setModels(r.models); setLoadError(''); })
      .catch((e) => { setModels([]); setLoadError(e.message); });
  }, [settings?.endpoint]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!settings) return null;

  const options = (current: string): Option[] => {
    const list = models.map((m) => ({ value: m, label: m }));
    const chatgpt = chatgptModels.map((m) => ({ value: m.id, label: m.name }));
    if (current && !models.includes(current) && !chatgptModels.some((m) => m.id === current)) list.unshift({ value: current, label: `${current} (not available)` });
    return [{ value: '', label: 'Automatic (first available model)' }, ...list, ...chatgpt];
  };

  const commitEndpoint = () => {
    const v = endpoint.trim();
    if (v && v !== settings.endpoint) updateSettings({ endpoint: v });
  };

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      const r = await api.post<{ ok: boolean; message: string }>('/api/models/test', {
        endpoint: endpoint.trim() || settings.endpoint,
        models: [settings.feedbackModel, settings.compareModel, settings.visionModel],
      });
      setResult(r);
      refreshStatus();
    } catch (e) {
      setResult({ ok: false, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="settings-box">
      <Section title="Models" desc="Local model, storage, appearance, shortcuts, and app information.">
        <Row title="Default feedback model" caption="Model used for single-source critique.">
          <Select value={settings.feedbackModel} options={options(settings.feedbackModel)} size="h52" primaryText onChange={(v) => updateSettings({ feedbackModel: v })} ariaLabel="Default feedback model" />
        </Row>
        <Row title="Default compare model" caption="Model used for 2–6 source comparisons.">
          <Select value={settings.compareModel} options={options(settings.compareModel)} size="h52" primaryText onChange={(v) => updateSettings({ compareModel: v })} ariaLabel="Default compare model" />
        </Row>
        <Row title="Vision model" caption="Model that reads photos for Retouch's Ask Director.">
          <Select value={settings.visionModel} options={options(settings.visionModel)} size="h52" primaryText onChange={(v) => updateSettings({ visionModel: v })} ariaLabel="Vision model" />
        </Row>
        <Row title="Local server URL" caption="OpenAI-compatible LM Studio endpoint.">
          <input
            className="input h52"
            value={endpoint}
            spellCheck={false}
            onChange={(e) => { setEndpoint(e.target.value); setResult(null); }}
            onBlur={commitEndpoint}
            onKeyDown={(e) => { if (e.key === 'Enter') commitEndpoint(); }}
            aria-label="Local server URL"
          />
          {loadError && <div className="test-result"><Icon name="status-alert" size={14} />{loadError}</div>}
        </Row>
      </Section>
      <div style={{ marginTop: -8 }}>
        <button type="button" className="btn w140" style={{ width: 'auto', minWidth: 140 }} onClick={test} disabled={testing}>
          {testing ? 'Testing…' : 'Test connection'}
        </button>
        {result && (
          <div className="test-result">
            <Icon name={result.ok ? 'status-active' : 'status-alert'} size={14} />
            <span>{result.message}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function ResponseLog() {
  const [rows, setRows] = useState<LoggedResponse[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    api.get<{ responses: LoggedResponse[] }>('/api/responses?limit=50').then((r) => setRows(r.responses)).catch(() => setRows([]));
  }, []);
  const tokens = (n: number | null) => (n == null ? '–' : n.toLocaleString());
  return (
    <Section title="Response log" desc="Every answer with its model, effort and tokens, so you can compare models on the same photo. ChatGPT answers are included in your ChatGPT plan.">
      {rows.length === 0 && <div className="mono-13">No responses yet.</div>}
      {rows.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: 'left' }}><th>When</th><th>Task</th><th>Model</th><th>Effort</th><th>In</th><th>Out</th><th>Cost</th></tr>
          </thead>
          <tbody>
            {rows.flatMap((r) => [
              <tr key={r.id} onClick={() => setOpen(open === r.id ? null : r.id)} style={{ cursor: 'pointer' }}>
                <td>{formatDate(r.createdAt)} {r.createdAt.slice(11, 16)}</td>
                <td>{r.kind}</td>
                <td>{r.model}</td>
                <td>{r.effort || 'default'}</td>
                <td>{tokens(r.inputTokens)}</td>
                <td>{tokens(r.outputTokens)}</td>
                <td>{r.costUsd ? `$${r.costUsd.toFixed(4)}` : '$0'}</td>
              </tr>,
              ...(open === r.id ? [
                <tr key={`${r.id}-text`}><td colSpan={7}><div className="output-text" style={{ whiteSpace: 'pre-wrap', padding: '8px 0' }}>{r.text}</div></td></tr>,
              ] : []),
            ])}
          </tbody>
        </table>
      )}
    </Section>
  );
}

function PersonalisationSection() {
  const { settings, updateSettings } = useApp();
  const [custom, setCustom] = useState(settings?.customInstructions || '');
  useEffect(() => { if (settings) setCustom(settings.customInstructions); }, [settings?.customInstructions]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!settings) return null;
  const opts = (xs: string[]) => xs.map((x) => ({ value: x, label: x }));
  return (
    <Section title="Personalisation">
      <Row title="Base style and tone" caption="Set the style and tone of how Director responds to you.">
        <Select value={settings.tone} options={opts(['Professional', 'Friendly', 'Candid'])} size="h52" primaryText onChange={(v) => updateSettings({ tone: v })} ariaLabel="Base style and tone" />
      </Row>
      <Row title="Warm" caption="How much warmth Director brings to its responses.">
        <Select value={settings.warmth} options={opts(['Less', 'More', 'Neutral'])} size="h52" primaryText onChange={(v) => updateSettings({ warmth: v })} ariaLabel="Warmth" />
      </Row>
      <Row title="Fast Answers" caption="Director can sometimes use its general knowledge to give fast, in-depth answers.">
        <Select value={settings.fastAnswers} options={opts(['Yes', 'No'])} size="h52" primaryText onChange={(v) => updateSettings({ fastAnswers: v })} ariaLabel="Fast answers" />
      </Row>
      <Row title="Custom instructions" caption="Enter custom instructions for Director here." top>
        <textarea
          className="textarea"
          rows={4}
          value={custom}
          placeholder=""
          onChange={(e) => setCustom(e.target.value)}
          onBlur={() => { if (custom !== settings.customInstructions) updateSettings({ customInstructions: custom }); }}
          aria-label="Custom instructions"
        />
      </Row>
    </Section>
  );
}

function AppearanceSection() {
  const { settings, updateSettings } = useApp();
  if (!settings) return null;
  return (
    <Section title="Appearance" desc="Choose the look you want">
      <Row title="Theme" caption="The approved Director theme.">
        <Select value={settings.theme} options={[{ value: 'Dark', label: 'Dark' }]} size="h52" primaryText onChange={(v) => updateSettings({ theme: v })} ariaLabel="Theme" />
      </Row>
      <Row title="Accent" caption="Choose a colour">
        <div className="swatches" role="radiogroup" aria-label="Accent colour">
          {ACCENTS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={settings.accent.toUpperCase() === c}
              aria-label={c}
              className={`swatch${settings.accent.toUpperCase() === c ? ' on' : ''}`}
              style={{ background: c }}
              onClick={() => updateSettings({ accent: c })}
            />
          ))}
        </div>
      </Row>
    </Section>
  );
}

function StorageSection() {
  const [info, setInfo] = useState<StorageInfo | null>(null);
  useEffect(() => { api.get<StorageInfo>('/api/storage').then(setInfo); }, []);
  const Box = ({ children }: { children: ReactNode }) => (
    <div className="input h52" style={{ display: 'flex', alignItems: 'center', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>{children}</div>
  );
  return (
    <Section title="Storage" desc="Director stores everything locally on this computer.">
      {info && (
        <>
          <Row title="Data folder" caption="Database and source copies live here."><Box><span title={info.dataDir}>{info.dataDir}</span></Box></Row>
          <Row title="Library" caption="Saved records and projects."><Box>{info.feedback} feedback · {info.comparisons} comparisons · {info.projects} projects</Box></Row>
          <Row title="Prompts" caption="Prompts in the Prompt Library."><Box>{info.prompts} prompts</Box></Row>
          <Row title="Sources" caption="Local source copies of uploaded images."><Box>{info.files} files · {formatBytes(info.filesBytes)}</Box></Row>
          <Row title="Database" caption="Size of the Director database."><Box>{formatBytes(info.dbBytes)}</Box></Row>
        </>
      )}
    </Section>
  );
}

function KeyboardSection() {
  const shortcuts = [
    ['Send message to Director', 'Enter'],
    ['New line in a message', 'Shift + Enter'],
    ['Get feedback from the prompt field', '⌘ + Enter'],
    ['Close a drawer, menu or dialog', 'Esc'],
  ];
  return (
    <Section title="Keyboard" desc="Shortcuts available in Director.">
      {shortcuts.map(([label, keys]) => (
        <div key={label} className="settings-row">
          <div className="settings-caption" style={{ width: 'auto', flex: 1 }}><b>{label}</b></div>
          <span className="kbd">{keys}</span>
        </div>
      ))}
    </Section>
  );
}

// Shown to the user; the server listens on 127.0.0.1:4747 behind the director.localhost proxy.
const MCP_URL = 'http://director.localhost/mcp';

function ContactSheetsSection() {
  const { settings, updateSettings } = useApp();
  const [shop, setShop] = useState<ShopInfo | null>(null);
  const [brief, setBrief] = useState(settings?.shopBrief || '');
  const [tokens, setTokens] = useState<AgentToken[]>([]);
  const [name, setName] = useState('');
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [history, setHistory] = useState<{ notes: number; photos: number } | null>(null);
  const [importMsg, setImportMsg] = useState('');

  const loadShop = () => api.get<ShopInfo>('/api/shop').then(setShop);
  const loadTokens = () => api.get<AgentToken[]>('/api/agents').then(setTokens);
  const loadHistory = () => api.get<{ notes: number; photos: number }>('/api/history/count').then(setHistory);
  useEffect(() => { loadShop(); loadTokens(); loadHistory(); }, [settings?.shopFolder, settings?.shopContextFile]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (settings) setBrief(settings.shopBrief); }, [settings?.shopBrief]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!settings) return null;

  const pickFolder = async (prompt: string) => (await api.post<{ path: string | null }>('/api/folders/pick', { prompt })).path;
  const chooseShop = async () => { const p = await pickFolder('Choose the shop folder (the one that contains Collections)'); if (p) updateSettings({ shopFolder: p }); };
  const copy = (key: string, value: string) => { navigator.clipboard.writeText(value); setCopied(key); setTimeout(() => setCopied(''), 1600); };

  const addToken = async () => {
    setError('');
    try {
      const t = await api.post<{ name: string; token: string }>('/api/agents', { name: name.trim() });
      setCreated(t);
      setName('');
      loadTokens();
    } catch (e) { setError((e as Error).message); }
  };
  const revoke = async (t: AgentToken) => {
    if (!window.confirm(`Revoke the token for ${t.name}? That agent loses access to Director straight away.`)) return;
    await api.del(`/api/agents/${t.id}`);
    loadTokens();
  };
  const importHistory = async () => {
    const file = settings.shopFolder ? `${settings.shopFolder}/Reference/Review-History/review-history.json` : '';
    const path = window.prompt('Path to review-history.json', file);
    if (!path) return;
    try {
      const r = await api.post<{ added: number }>('/api/history/import', { path });
      setImportMsg(r.added ? `Imported ${r.added} notes.` : 'Nothing new to import.');
      loadHistory();
    } catch (e) { setImportMsg((e as Error).message); }
  };

  const tokenValue = created?.token || '<token>';
  const claudeCmd = `claude mcp add --transport http director ${MCP_URL} --header "Authorization: Bearer ${tokenValue}"`;
  const codexToml = [
    '[mcp_servers.director]',
    `url = "${MCP_URL}"`,
    `http_headers = { Authorization = "Bearer ${tokenValue}" }`,
    '',
    '# Lets Codex save reviews without asking each time (needed for codex exec)',
    '[mcp_servers.director.tools.submit_review]',
    'approval_mode = "approve"',
    '[mcp_servers.director.tools.submit_recheck]',
    'approval_mode = "approve"',
  ].join('\n');

  return (
    <div className="settings-box">
      <Section title="Shop" desc="Contact sheets choose photos for your shop collections.">
        <Row title="Shop folder" caption="The folder that contains Collections/<collection>/Selects.">
          <div className="input h52" style={{ display: 'flex', alignItems: 'center', overflow: 'hidden', whiteSpace: 'nowrap' }}>
            <span className="trim" title={settings.shopFolder}>{settings.shopFolder || 'Not set'}</span>
          </div>
          <div className="row gap-8" style={{ marginTop: 12 }}>
            <button type="button" className="btn secondary small" onClick={chooseShop}>Choose folder…</button>
          </div>
          {shop && (
            <div className="test-result">
              <Icon name={shop.ok ? 'status-active' : 'status-alert'} size={14} />
              <span>{shop.ok ? `${shop.collections.length} collections: ${shop.collections.map((c) => `${c.name} (${c.selects.length})`).join(', ')}` : 'No Collections folder found here.'}</span>
            </div>
          )}
        </Row>
        <Row title="House rules" caption="A text or Markdown file agents read first: editions, papers, curation rules.">
          <input
            className="input h52"
            defaultValue={settings.shopContextFile}
            key={settings.shopContextFile}
            spellCheck={false}
            placeholder="/path/to/shop-context.md"
            onBlur={(e) => { if (e.target.value.trim() !== settings.shopContextFile) updateSettings({ shopContextFile: e.target.value.trim() }); }}
            aria-label="House rules file"
          />
          {shop && settings.shopContextFile && (
            <div className="test-result">
              <Icon name={shop.context ? 'status-active' : 'status-alert'} size={14} />
              <span>{shop.context ? `Read ${shop.context.length.toLocaleString()} characters.` : 'That file could not be read.'}</span>
            </div>
          )}
        </Row>
        <Row title="Shop brief" caption="What every agent is asked to do on a contact sheet." top>
          <textarea
            className="textarea"
            rows={9}
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            onBlur={() => { if (brief !== settings.shopBrief) updateSettings({ shopBrief: brief }); }}
            aria-label="Shop brief"
          />
        </Row>
        <Row title="Earlier notes" caption="Advice from past chats, shown with each photo and available to agents.">
          <div className="input h52" style={{ display: 'flex', alignItems: 'center' }}>
            {history ? `${history.notes} notes on ${history.photos} photos` : '…'}
          </div>
          <div className="row gap-8" style={{ marginTop: 12 }}>
            <button type="button" className="btn secondary small" onClick={importHistory}>Import review history…</button>
          </div>
          {importMsg && <div className="test-result"><Icon name="status-active" size={14} /><span>{importMsg}</span></div>}
        </Row>
      </Section>

      <Section title="Agent access" desc="Agents (Claude, Codex, Ateliar) connect to Director with their own token. They can read sheets, look at photos and submit reviews. They cannot approve, move or delete anything. Director must be open.">
        <Row title="Connection" caption="Director's agent address.">
          <div className="input h52" style={{ display: 'flex', alignItems: 'center' }}><span className="trim">{MCP_URL}</span></div>
        </Row>
        <Row title="Tokens" caption="One per agent. Revoke any time." top>
          <div>
            {tokens.length === 0 && <p className="help">No agent tokens yet.</p>}
            {tokens.map((t) => (
              <div key={t.id} className="agent-token">
                <div className="settings-caption" style={{ width: 'auto' }}>
                  <b>{t.name}</b>
                  <span>{t.prefix}… · created {formatDate(t.createdAt)} · {t.lastUsedAt ? `last used ${formatDate(t.lastUsedAt)}` : 'not used yet'}</span>
                </div>
                <button type="button" className="btn cancel small" onClick={() => revoke(t)}>Revoke</button>
              </div>
            ))}
            <div className="row gap-8" style={{ marginTop: 16 }}>
              <input className="input" style={{ flex: 1 }} value={name} placeholder="Agent name, e.g. Claude" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addToken(); }} aria-label="Agent name" />
              <button type="button" className="btn" onClick={addToken} disabled={!name.trim()}>New token</button>
            </div>
            {error && <div className="form-error" style={{ marginTop: 8 }}>{error}</div>}
          </div>
        </Row>
        {created && (
          <Row title={`Token for ${created.name}`} caption="Shown once. Copy it now; Director keeps only a fingerprint." top>
            <div className="output-box auto"><div className="output-text mono-13">{created.token}</div></div>
            <div className="row gap-8" style={{ marginTop: 12 }}>
              <button type="button" className="btn secondary small" onClick={() => copy('token', created.token)}>{copied === 'token' ? 'Copied' : 'Copy token'}</button>
              <button type="button" className="btn secondary small" onClick={() => setCreated(null)}>Done</button>
            </div>
          </Row>
        )}
        <Row title="Claude Code" caption="Run once in Terminal." top>
          <div className="output-box auto"><div className="output-text mono-13">{claudeCmd}</div></div>
          <div style={{ marginTop: 12 }}><button type="button" className="btn secondary small" onClick={() => copy('claude', claudeCmd)}>{copied === 'claude' ? 'Copied' : 'Copy command'}</button></div>
        </Row>
        <Row title="Codex" caption="Add to ~/.codex/config.toml." top>
          <div className="output-box auto"><div className="output-text mono-13">{codexToml}</div></div>
          <div style={{ marginTop: 12 }}><button type="button" className="btn secondary small" onClick={() => copy('codex', codexToml)}>{copied === 'codex' ? 'Copied' : 'Copy settings'}</button></div>
        </Row>
      </Section>
    </div>
  );
}

type CustomDraft = { id: string; name: string; baseUrl: string; models: string; apiKey: string; keyHint: string; removeKey?: boolean };

function ImageServicesSection() {
  const [s, setS] = useState<ImageServiceSettings | null>(null);
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState('');
  const [custom, setCustom] = useState<CustomDraft[]>([]);
  const fromStatus = (st: ImageServiceSettings) => {
    setS(st);
    setCustom(st.custom.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, models: c.models.join(', '), apiKey: '', keyHint: c.keyHint })));
  };
  useEffect(() => { api.get<ImageServiceSettings>('/api/retouch/settings').then(fromStatus); }, []);
  if (!s) return null;

  const patch = async (body: unknown, done?: string) => {
    setMsg('');
    try { fromStatus(await api.patch<ImageServiceSettings>('/api/retouch/settings', body)); if (done) setMsg(done); } catch (e) { setMsg((e as Error).message); }
  };
  const importMise = async () => {
    if (!window.confirm('Copy MISE\'s image service settings on this Mac (Venice key, Codex, other services) into the Retouch Engine? Its current ones are replaced.')) return;
    try { fromStatus(await api.post<ImageServiceSettings>('/api/retouch/settings/import-mise')); setMsg('Copied from MISE.'); } catch (e) { setMsg((e as Error).message); }
  };
  const setC = (i: number, p: Partial<CustomDraft>) => setCustom((cs) => cs.map((c, j) => (j === i ? { ...c, ...p } : c)));

  return (
    <div className="settings-box">
      <Section title="Image services" desc="Used by Retouch to fix photos. Shared by all your apps through the Retouch Engine. Keys stay on this Mac and are never shown again.">
        {s.miseAvailable && (
          <Row title="Copy from MISE" caption="MISE on this Mac already has image services set up.">
            <div><button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={importMise}>Copy MISE's settings</button></div>
          </Row>
        )}
        <Row title="Venice API key" caption="Sharpen, Fix, Paint & Fix, Upscale and Remove Background. Paid per picture from your Venice balance.">
          <input className="input h52" type="password" value={key} autoComplete="off" spellCheck={false}
            placeholder={s.venice.configured ? `Saved (${s.venice.keyHint}). Type a new key to replace it.` : 'Paste your Venice API key'}
            onChange={(e) => setKey(e.target.value)} aria-label="Venice API key" />
          <div className="row gap-8" style={{ marginTop: 12 }}>
            <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} disabled={!key.trim()} onClick={() => { patch({ venice: { apiKey: key } }, 'Venice key saved.'); setKey(''); }}>Save key</button>
            {s.venice.configured && <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={() => { if (window.confirm('Remove the saved Venice key?')) patch({ venice: { removeKey: true } }, 'Venice key removed.'); }}>Remove key</button>}
          </div>
        </Row>
        <Row title="Venice Safe Mode" caption="Venice blurs pictures it considers adult content while this is on.">
          <label className="check"><input type="checkbox" checked={s.venice.safeMode} onChange={(e) => patch({ venice: { safeMode: e.target.checked } })} /> Safe Mode</label>
        </Row>
        <Row title="ChatGPT through Codex" caption="Sharpen and Fix with your ChatGPT plan, no API key. Needs the Codex app signed in on this Mac.">
          <div className="test-result" style={{ marginTop: 0 }}>
            <Icon name={s.codex.found ? 'status-active' : 'status-alert'} size={14} />
            <span>{s.codex.found ? `Found: ${s.codex.path}` : 'Codex was not found on this Mac.'}</span>
          </div>
          <div style={{ marginTop: 12 }}>
            <Select value={s.codex.model} size="h52" primaryText options={s.codex.models.map((m) => ({ value: m.id, label: m.name }))} onChange={(v) => patch({ codex: { model: v } })} ariaLabel="ChatGPT model" />
          </div>
        </Row>
        <Row title="Other services" caption="Any service that speaks the OpenAI Images API (address, key, model names). Used for Sharpen and Fix." top>
          <div className="rt-stack">
            {custom.map((c, i) => (
              <div key={c.id || i} className="rt-custom">
                <input className="input" value={c.name} placeholder="Name" onChange={(e) => setC(i, { name: e.target.value })} aria-label="Service name" />
                <input className="input" value={c.baseUrl} placeholder="https://api.example.com/v1" spellCheck={false} onChange={(e) => setC(i, { baseUrl: e.target.value })} aria-label="Service address" />
                <input className="input" type="password" value={c.apiKey} autoComplete="off" placeholder={c.keyHint ? `Key saved (${c.keyHint})` : 'API key'} onChange={(e) => setC(i, { apiKey: e.target.value })} aria-label="Service API key" />
                <input className="input" value={c.models} placeholder="Model names, comma separated" spellCheck={false} onChange={(e) => setC(i, { models: e.target.value })} aria-label="Model names" />
                <div><button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={() => setCustom((cs) => cs.filter((_, j) => j !== i))}>Remove service</button></div>
              </div>
            ))}
            <div className="row gap-8">
              <button type="button" className="btn secondary small" style={{ padding: '0 14px' }} onClick={() => setCustom((cs) => [...cs, { id: '', name: '', baseUrl: '', models: '', apiKey: '', keyHint: '' }])}>Add service</button>
              <button type="button" className="btn small" style={{ padding: '0 14px' }} onClick={() => patch({ custom: custom.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, models: c.models, apiKey: c.apiKey })) }, 'Services saved.')}>Save services</button>
            </div>
          </div>
        </Row>
        {msg && <div className="test-result"><span>{msg}</span></div>}
      </Section>
    </div>
  );
}
