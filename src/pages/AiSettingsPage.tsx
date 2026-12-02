import { useEffect, useState } from 'react';
import type { Session } from '../types';
import { ApiError } from '../lib/api';
import {
  PROVIDER_LABELS,
  deleteAiKey,
  getAiModels,
  getAiSettings,
  getAiUsage,
  loadAiProviders,
  saveAiKey,
  saveAiSettings,
  testAiKey,
  type AiModelGroup,
  type AiProviderInfo,
  type AiSettings,
  type AiUsage,
} from '../lib/ai';
import { timeAgo } from '../lib/time';
import { TopBar } from '../components/TopBar';
import { useConfirm } from '../components/ConfirmDialog';
import { ModelPicker, ProviderMark } from '../components/ModelPicker';

const BADGES: Record<AiProviderInfo['state'], { label: string; cls: string }> = {
  user_key: { label: 'Connected · your key', cls: 'ok' },
  workspace_key: { label: 'Connected · workspace key', cls: 'ws' },
  needs_attention: { label: 'Needs attention', cls: 'warn' },
  not_connected: { label: 'Not connected', cls: '' },
};
const BAR_COLOURS = { gemini: '#1a63c4', groq: '#d0632c', openrouter: '#6b7280' } as const;

/** Settings → AI providers (screen 12): the user's own keys, the assistant's default model, data sharing and usage. */
export function AiSettingsPage({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const [providers, setProviders] = useState<AiProviderInfo[] | null | undefined>(undefined);
  const [groups, setGroups] = useState<AiModelGroup[] | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [usage, setUsage] = useState<AiUsage | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const { confirm, dialog } = useConfirm();

  const loadModels = () => getAiModels().then(setGroups);
  useEffect(() => {
    loadAiProviders()
      .then(async (p) => {
        setProviders(p);
        if (!p) return;
        const [s, u] = await Promise.all([getAiSettings(), getAiUsage(), loadModels()]);
        setSettings(s);
        setUsage(u);
      })
      .catch((e) => setError(e.message));
  }, []);

  const updateProvider = (info: AiProviderInfo) => {
    setProviders((list) => list?.map((p) => (p.id === info.id ? info : p)));
    loadModels().catch(() => undefined); // the picker shows the new key's models
  };
  const reloadProviders = () => loadAiProviders().then((p) => (setProviders(p), loadModels()));

  const save = async (next: AiSettings, what: string) => {
    setSettings(next);
    setSaved('');
    try {
      setSettings(await saveAiSettings(next));
      setSaved(what);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="page">
      <TopBar session={session} onLogout={onLogout} />
      {dialog}
      <main className="container">
        <div className="page-head">
          <div>
            <h1>AI providers</h1>
            <p className="muted">
              Connect the AI services the template assistant may use. Keys are encrypted on the server and never shown again after you save them.
            </p>
          </div>
        </div>
        {error && <div className="alert error">{error}</div>}
        {providers === undefined && !error && <p className="muted">Loading…</p>}
        {providers === null && (
          <div className="alert info" data-testid="ai-off">
            The AI assistant is turned off on this DataDesk server.
          </div>
        )}
        {providers && (
          <div className="settings-layout">
            <div>
              {providers.map((p) => (
                <ProviderCard
                  key={p.id}
                  info={p}
                  onChange={updateProvider}
                  onRemove={async () => {
                    const ok = await confirm({
                      title: `Remove your ${PROVIDER_LABELS[p.id].name} key?`,
                      message: p.workspaceKey
                        ? 'The assistant will use the workspace key set by your administrator instead.'
                        : `${PROVIDER_LABELS[p.id].name} will no longer be available in the assistant.`,
                      confirmLabel: 'Remove key',
                      danger: true,
                    });
                    if (!ok) return;
                    try {
                      await deleteAiKey(p.id);
                      await reloadProviders();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e));
                    }
                  }}
                />
              ))}
            </div>
            <div>
              <section className="card-box">
                <h3>Assistant default</h3>
                <p className="muted small">Used when you open the assistant. You can switch provider or model in the assistant at any time.</p>
                <ModelPicker
                  label="Default AI model"
                  align="left"
                  groups={groups}
                  value={settings?.defaultModel ?? null}
                  onChange={(m) => settings && save({ ...settings, defaultModel: m }, 'Default model saved.')}
                />
                {settings && !settings.defaultModel && (
                  <p className="muted small mt-s">Not set: the assistant starts with the recommended model of the first connected provider.</p>
                )}
                {settings?.defaultModel && (
                  <button className="linklike small mt-s" onClick={() => save({ ...settings, defaultModel: null }, 'Default cleared: the recommended model is used.')}>
                    Use the recommended model instead
                  </button>
                )}
              </section>

              <section className="card-box">
                <h3>What is sent to the AI</h3>
                <ul className="small" style={{ paddingLeft: 18, lineHeight: 1.6 }}>
                  <li>
                    <strong>The template definition</strong> (always): names, types, required flags, aliases and rules.
                  </li>
                  <li>
                    <strong>Column headers of a sample CSV</strong>, only when you attach one.
                  </li>
                  <li>Never your uploads or their data.</li>
                </ul>
                <label className="switch">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="Allow sample rows"
                    checked={settings?.allowSampleRows ?? false}
                    disabled={!settings}
                    onChange={(e) => settings && save({ ...settings, allowSampleRows: e.target.checked }, e.target.checked ? 'Sample rows allowed.' : 'Sample rows turned off.')}
                  />
                  <span>
                    <strong>Sample rows (first 20)</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      Off: no cell values leave DataDesk. On: you can choose to send them for each file, for better type and rule suggestions.
                    </span>
                  </span>
                </label>
              </section>
              {saved && (
                <div className="alert ok slim" role="status">
                  {saved}
                </div>
              )}

              {usage && <UsageCard usage={usage} />}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

function ProviderCard({ info, onChange, onRemove }: { info: AiProviderInfo; onChange: (i: AiProviderInfo) => void; onRemove: () => void }) {
  const label = PROVIDER_LABELS[info.id];
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [fieldError, setFieldError] = useState('');
  const badge = BADGES[info.state];
  const showInput = info.userKeysEnabled && (editing || info.keySource === null);

  const saveKey = async () => {
    setBusy('save');
    setResult(null);
    setFieldError('');
    try {
      const r = await saveAiKey(info.id, key);
      onChange(r.provider);
      setKey('');
      setEditing(false);
      setResult({ ok: true, text: r.sameAsBefore ? 'This key was already saved. It has been checked again.' : `${label.name} accepted the key. It is saved and encrypted.` });
    } catch (e) {
      if (e instanceof ApiError && e.fields.apiKey) setFieldError(e.fields.apiKey);
      else setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setResult(null);
    try {
      const r = await testAiKey(info.id);
      onChange(r.provider);
      setResult({ ok: r.check.ok, text: r.check.message });
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={`card-box provider${info.keySource ? '' : ' none'}`} data-testid={`provider-${info.id}`} aria-label={label.name}>
      <div className="provider-head">
        <div className="row gap">
          <ProviderMark id={info.id} large />
          <div>
            <h3 style={{ margin: 0 }}>{label.name}</h3>
            <div className="muted small">{label.blurb}</div>
          </div>
        </div>
        <span className={`ai-tag ${badge.cls}`}>{badge.label}</span>
      </div>

      {info.keySource === 'user' && (
        <p className="small mt-s">
          Your key <span className="mono">••••••••{info.last4}</span>
          {info.checkedAt && <span className="muted"> · checked {timeAgo(Date.parse(info.checkedAt))}</span>}
        </p>
      )}
      {info.keySource === 'workspace' && <p className="small mt-s muted">Using the workspace key set by your administrator, with the workspace's limits.</p>}
      {info.state === 'needs_attention' && (
        <div className="alert warn small mt-s">
          {info.keySource === 'user' || info.last4
            ? `${label.name} rejected your key, or it can no longer be read. Replace it${info.workspaceKey ? ', or remove it to use the workspace key' : ''}.`
            : `${label.name} rejected the workspace key. Ask your administrator to check it${info.userKeysEnabled ? ', or add your own key' : ''}.`}
        </div>
      )}
      {!info.userKeysEnabled && info.keySource === null && (
        <p className="muted small mt-s">Not available: no workspace key is set, and personal keys aren't enabled on this server.</p>
      )}

      {showInput && (
        <form
          className="key-row"
          onSubmit={(e) => {
            e.preventDefault();
            saveKey();
          }}
        >
          <label className="field" style={{ flex: 1 }}>
            <span>API key</span>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={`${label.name} API key`}
              aria-invalid={fieldError ? true : undefined}
              placeholder={`Paste your ${label.name} key`}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setFieldError('');
              }}
            />
          </label>
          <button className="btn primary" type="submit" disabled={key.trim().length < 8 || busy !== null}>
            {busy === 'save' ? 'Checking…' : 'Test & save'}
          </button>
          {editing && (
            <button type="button" className="btn" onClick={() => (setEditing(false), setKey(''), setFieldError(''))}>
              Cancel
            </button>
          )}
        </form>
      )}
      {fieldError && <div className="field-error">{fieldError}</div>}

      {(info.keySource !== null || (info.state === 'needs_attention' && info.last4)) && (
        <div className="row gap wrap mt-s">
          {info.keySource !== null && (
            <button className="btn sm" onClick={test} disabled={busy !== null}>
              {busy === 'test' ? 'Testing…' : 'Test connection'}
            </button>
          )}
          {info.userKeysEnabled && !editing && (
            <button className="btn sm" onClick={() => setEditing(true)}>
              {info.keySource === 'user' || info.last4 ? 'Replace key' : 'Use my own key'}
            </button>
          )}
          {info.last4 && (
            <button className="btn sm danger" onClick={onRemove}>
              Remove my key
            </button>
          )}
        </div>
      )}
      {result && (
        <div className={`alert ${result.ok ? 'ok' : 'error'} slim mt-s`} role="status">
          {result.text}
        </div>
      )}
    </section>
  );
}

function UsageCard({ usage }: { usage: AiUsage }) {
  const total = usage.month.byProvider.reduce((n, p) => n + p.requests, 0);
  return (
    <section className="card-box" data-testid="usage">
      <div className="row between">
        <h3>Usage this month</h3>
        <span className="muted small">
          Limit {usage.limit.max} per {usage.limit.windowMinutes} min · {usage.limit.used} used now
        </span>
      </div>
      <div className="small">
        <div>
          <strong>{usage.month.requests}</strong> requests ({usage.month.applied} changes applied, {usage.month.discarded} discarded)
        </div>
        <div>
          <strong>{usage.month.inputTokens.toLocaleString()}</strong> tokens in · {usage.month.outputTokens.toLocaleString()} out
        </div>
      </div>
      {total > 0 && (
        <>
          <div className="usage-bar" aria-hidden>
            {usage.month.byProvider.map((p) => (
              <i key={p.provider} style={{ width: `${(100 * p.requests) / total}%`, background: BAR_COLOURS[p.provider] }} />
            ))}
          </div>
          <div className="row gap small mt-s">
            {usage.month.byProvider.map((p) => (
              <span key={p.provider} className="legend">
                <i style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, marginRight: 4, background: BAR_COLOURS[p.provider] }} />
                {PROVIDER_LABELS[p.provider].name} {p.requests}
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
