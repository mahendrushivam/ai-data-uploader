import { useEffect, useRef, useState } from 'react';
import type { AiModelGroup, AiProviderInfo, ModelChoice } from '../lib/ai';
import { PROVIDER_LABELS } from '../lib/ai';
import { timeAgo } from '../lib/time';

const TAG_LABELS = { recommended: 'Recommended', best_quality: 'Best quality', lowest_cost: 'Lowest cost' } as const;
const STATE_TAGS: Record<AiProviderInfo['state'], { label: string; cls: string }> = {
  user_key: { label: 'your key', cls: 'ok' },
  workspace_key: { label: 'workspace key', cls: 'ws' },
  needs_attention: { label: 'needs attention', cls: 'warn' },
  not_connected: { label: 'not connected', cls: '' },
};

const ctx = (n: number | null) => (n === null ? '' : n >= 1_000_000 ? `${Math.round(n / 1_000_000)}M ctx` : `${Math.round(n / 1000)}k ctx`);

export function ProviderMark({ id, large }: { id: ModelChoice['provider']; large?: boolean }) {
  return (
    <span className={`pmark pm-${id}${large ? ' lg' : ''}`} aria-hidden>
      {PROVIDER_LABELS[id].mark}
    </span>
  );
}

/**
 * One picker for provider and model (screen 13). The list is each provider's live list, curated on the server
 * (tags, hidden counts); unconnected providers stay visible with a link to Settings.
 */
export function ModelPicker({
  groups,
  value,
  onChange,
  onRefresh,
  onMakeDefault,
  align = 'right',
  label = 'AI model',
}: {
  groups: AiModelGroup[] | null;
  value: ModelChoice | null;
  onChange: (m: ModelChoice) => void;
  onRefresh?: () => void;
  /** shows "Make this my default" (it saves the user's setting) */
  onMakeDefault?: (m: ModelChoice) => void;
  align?: 'left' | 'right';
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyTagged, setOnlyTagged] = useState(false);
  const [makeDefault, setMakeDefault] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const pick = (m: ModelChoice) => {
    onChange(m);
    if (makeDefault) onMakeDefault?.(m);
    setOpen(false);
  };
  const q = query.trim().toLowerCase();
  const updated = groups?.map((g) => g.updatedAt).filter(Boolean).sort()[0];

  return (
    <div className="model-picker" ref={root} onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setOpen(false))}>
      <button type="button" className="model-btn" aria-label={label} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        {value ? (
          <>
            <ProviderMark id={value.provider} />
            {PROVIDER_LABELS[value.provider].name} · <span className="m">{value.model}</span>
          </>
        ) : (
          <span className="muted">{groups ? 'Choose a model' : 'Loading models…'}</span>
        )}
        <span className="muted" aria-hidden>
          {open ? '▴' : '▾'}
        </span>
      </button>
      {open && (
        <div className={`model-pop${align === 'left' ? ' left' : ''}`} role="dialog" aria-label="Choose an AI model">
          <div className="search">
            <input autoFocus aria-label="Search models" placeholder="⌕ Search models…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <div className="row gap mt-s">
              <button type="button" className={`fchip${onlyTagged ? '' : ' on'}`} onClick={() => setOnlyTagged(false)}>
                All
              </button>
              <button type="button" className={`fchip${onlyTagged ? ' on' : ''}`} onClick={() => setOnlyTagged(true)}>
                Recommended
              </button>
            </div>
          </div>
          {!groups && <div className="model-note">Loading models…</div>}
          {groups?.map((g) => {
            const models = g.models.filter((m) => (!q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)) && (!onlyTagged || m.tags.length));
            const hidden = g.hidden.noStructuredOutput + g.hidden.notAllowed;
            const tag = STATE_TAGS[g.state];
            return (
              <div key={g.id} role="group" aria-label={g.name}>
                <div className="model-group">
                  <ProviderMark id={g.id} />
                  {g.name}
                  <span className={`ai-tag ${tag.cls}`}>{tag.label}</span>
                </div>
                {g.state === 'not_connected' ? (
                  <div className="model-note">
                    Connect {g.name} to use its models.{' '}
                    <a href="#/settings/ai" onClick={() => setOpen(false)}>
                      Connect in Settings →
                    </a>
                  </div>
                ) : g.error ? (
                  <div className="model-note" role="alert">
                    {g.error.message}{' '}
                    {g.error.code === 'auth' && (
                      <a href="#/settings/ai" onClick={() => setOpen(false)}>
                        Update the key in Settings →
                      </a>
                    )}
                  </div>
                ) : (
                  <div role="listbox" aria-label={`${g.name} models`}>
                    {models.map((m) => {
                      const selected = value?.provider === g.id && value.model === m.id;
                      return (
                        <button key={m.id} type="button" role="option" aria-selected={selected} className="model-row" onClick={() => pick({ provider: g.id, model: m.id })}>
                          <span className="tick">{selected ? '✓' : ''}</span>
                          <span className="mn">{m.id}</span>
                          {m.tags.map((t) => (
                            <span key={t} className={`ai-tag${t === 'recommended' ? ' recommended' : ''}`}>
                              {TAG_LABELS[t]}
                            </span>
                          ))}
                          <span className="ctx">{ctx(m.contextWindow)}</span>
                        </button>
                      );
                    })}
                    {!models.length && <div className="model-note">{q || onlyTagged ? 'No matching models.' : 'No models available.'}</div>}
                    {hidden > 0 && !q && (
                      <div className="model-note">
                        {hidden} more model{hidden === 1 ? '' : 's'} hidden
                        {g.hidden.noStructuredOutput ? `: ${g.hidden.noStructuredOutput} can't return structured output` : ''}
                        {g.hidden.notAllowed ? `${g.hidden.noStructuredOutput ? ',' : ':'} ${g.hidden.notAllowed} not enabled on this server` : ''}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {(onMakeDefault || onRefresh) && (
            <div className="model-foot">
              {onMakeDefault ? (
                <label className="check">
                  <input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} />
                  Make this my default
                </label>
              ) : (
                <span />
              )}
              {onRefresh && (
                <button type="button" className="linklike small" onClick={onRefresh}>
                  {updated ? `Updated ${timeAgo(Date.parse(updated))}` : 'Refresh'} ↻
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
