import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useApp } from '../store';
import { api, formatBytes, formatDate, type AgentToken, type ShopInfo, type StorageInfo } from '../api';
import { TopBar, Header } from '../components/Shell';
import { Select, type Option } from '../components/Select';
import { Icon } from '../components/Icon';

const SECTIONS = [
  { id: 'models', label: 'Model' },
  { id: 'personalisation', label: 'Personalisation' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'contact-sheets', label: 'Contact Sheets' },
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
          {section === 'models' && <ModelsSection />}
          {section === 'personalisation' && <PersonalisationSection />}
          {section === 'appearance' && <AppearanceSection />}
          {section === 'contact-sheets' && <ContactSheetsSection />}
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
    if (current && !models.includes(current)) list.unshift({ value: current, label: `${current} (not available)` });
    return [{ value: '', label: 'Automatic (first available model)' }, ...list];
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
        <Row title="Vision model" caption="Local model that can read images.">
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
