import { useEffect, useMemo, useRef, useState } from 'react';
import type { TemplateChange } from '@datadesk/shared/templateChanges';
import type { Session } from '../types';
import { ApiError } from '../lib/api';
import {
  PROVIDER_LABELS,
  assistTemplate,
  chooseModel,
  describeChange,
  getAiModels,
  getAiSettings,
  recordAiOutcome,
  rememberModel,
  rememberedModel,
  saveAiSettings,
  toggleChange,
  type AiModelGroup,
  type AiSettings,
  type ChatTurn,
  type ModelChoice,
  type TemplateAssistResponse,
} from '../lib/ai';
import { applyToDraft, draftToShape } from '../lib/aiChanges';
import type { DraftTemplate } from '../lib/templateDraft';
import { elapsed } from '../lib/time';
import { ModelPicker } from './ModelPicker';

interface Suggestion {
  response: TemplateAssistResponse;
  selected: boolean[];
  status: 'pending' | 'applied' | 'discarded';
  confirmText: string;
  applied?: number;
}
type Item =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string; by: string; ms?: number; suggestion?: Suggestion }
  | { kind: 'error'; code: string; message: string; retryAfterS: number | null; at: number; request: string }
  | { kind: 'note'; text: string };

const EDIT_SUGGESTIONS = ['Add a required priority column (low, medium, high)', 'Suggest header aliases for every column', 'Which rules would you add to this template?'];
const CONFIRM_WORD = 'REMOVE';

export interface AssistantPanelProps {
  session: Session;
  mode: 'edit' | 'create';
  templateId?: string;
  /** the builder's current draft (what the assistant sees and what suggestions apply to) */
  draft: DraftTemplate;
  /** the changes to preview in the column table (null = no suggestion pending) */
  onPreview: (changes: TemplateChange[] | null) => void;
  /** applies changes to the draft; returns how many applied */
  onApply: (changes: TemplateChange[], requestId: string) => { applied: number };
  /** a conversation started elsewhere ("Create with AI") */
  initialConversation?: ChatTurn[];
}

/** The assistant tab of the template builder (screens 13–15, states in screen 17). */
export function AssistantPanel({ session, mode, templateId, draft, onPreview, onApply, initialConversation }: AssistantPanelProps) {
  const [groups, setGroups] = useState<AiModelGroup[] | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [model, setModel] = useState<ModelChoice | null>(null);
  const [items, setItems] = useState<Item[]>(() =>
    (initialConversation ?? []).map((t) => (t.role === 'user' ? { kind: 'user', text: t.text } : { kind: 'assistant', text: t.text, by: t.by ?? 'Assistant' })),
  );
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<{ since: number; ctl: AbortController } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [now, setNow] = useState(Date.now());
  const chatEnd = useRef<HTMLDivElement>(null);

  const load = (refresh = false) =>
    Promise.all([getAiModels(refresh), settings ? Promise.resolve(settings) : getAiSettings()])
      .then(([g, s]) => {
        setGroups(g);
        setSettings(s);
        setModel((m) => (m && chooseModel(g, m, null) === m ? m : chooseModel(g, rememberedModel(session.userId), s.defaultModel)));
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A clock for "drafting… 4 s" and retry countdowns.
  const ticking = busy !== null || items.some((i) => i.kind === 'error' && i.retryAfterS);
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  // Keep the newest message in view. A block body (not `() => el.scrollIntoView()`): an effect must return nothing
  // or a cleanup function, and browsers/polyfills differ in what scrollIntoView returns.
  useEffect(() => {
    const end = chatEnd.current;
    if (end && typeof end.scrollIntoView === 'function') end.scrollIntoView({ block: 'nearest' });
  }, [items.length, busy]);

  const pendingIndex = items.findIndex((i) => i.kind === 'assistant' && i.suggestion?.status === 'pending');
  const pending = pendingIndex === -1 ? null : (items[pendingIndex] as Extract<Item, { kind: 'assistant' }>).suggestion!;
  const selectedChanges = useMemo(() => (pending ? pending.response.changes.filter((_, i) => pending.selected[i]) : null), [pending]);

  // What re-applying the pending suggestion to the CURRENT draft would do (the user may have edited since).
  const recheck = useMemo(() => (selectedChanges ? applyToDraft(draft, selectedChanges).results : []), [draft, selectedChanges]);
  const stale = recheck.map((r, i) => ({ r, i })).filter((x) => x.r.status === 'skipped');

  useEffect(() => {
    onPreview(selectedChanges);
  }, [selectedChanges]); // eslint-disable-line react-hooks/exhaustive-deps

  const connected = groups?.filter((g) => g.state !== 'not_connected') ?? [];
  const providerName = model ? PROVIDER_LABELS[model.provider].name : 'the AI provider';

  const updatePending = (fn: (s: Suggestion) => Suggestion) =>
    setItems((list) => list.map((it, i) => (i === pendingIndex && it.kind === 'assistant' && it.suggestion ? { ...it, suggestion: fn(it.suggestion) } : it)));

  const finishPending = (status: 'applied' | 'discarded', applied = 0) => {
    if (!pending) return;
    recordAiOutcome(pending.response.requestId, applied, pending.response.changes.length - applied);
    updatePending((s) => ({ ...s, status, applied }));
  };

  async function send(text: string, opts: { repeat?: boolean } = {}) {
    const message = text.trim();
    if (!message || !model || busy) return;
    if (pending) finishPending('discarded');
    const history = items
      .filter((i): i is Extract<Item, { kind: 'user' | 'assistant' }> => i.kind === 'user' || i.kind === 'assistant')
      .map((i) => ({ role: i.kind, content: i.text }))
      .slice(-10);
    if (!opts.repeat) setItems((l) => [...l, { kind: 'user', text: message }]);
    setInput('');
    const ctl = new AbortController();
    setBusy({ since: Date.now(), ctl });
    try {
      const res = await assistTemplate({ provider: model.provider, model: model.model, mode, templateId, draft: draftToShape(draft), message, history }, ctl.signal);
      rememberModel(session.userId, model);
      const by = `${PROVIDER_LABELS[res.provider].name} · ${res.model}`;
      setItems((l) => [
        ...l,
        {
          kind: 'assistant',
          text: res.reply,
          by,
          ms: res.usage.latencyMs,
          suggestion: res.changes.length ? { response: res, selected: res.changes.map(() => true), status: 'pending', confirmText: '' } : undefined,
        },
      ]);
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(0, 'error', String(e));
      if (err.code === 'cancelled') setItems((l) => [...l, { kind: 'note', text: 'Cancelled.' }]);
      else {
        const retry = typeof err.details.retryAfterS === 'number' ? err.details.retryAfterS : null;
        setItems((l) => [...l, { kind: 'error', code: err.code, message: err.message, retryAfterS: retry, at: Date.now(), request: message }]);
      }
    } finally {
      setBusy(null);
    }
  }

  const apply = () => {
    if (!pending || !selectedChanges) return;
    const { applied } = onApply(selectedChanges, pending.response.requestId);
    finishPending('applied', applied);
    setItems((l) => [...l, { kind: 'note', text: `${applied} change${applied === 1 ? '' : 's'} applied to the draft` }]);
  };

  const switchModel = (m: ModelChoice) => {
    if (model && (m.provider !== model.provider || m.model !== model.model) && items.length) {
      setItems((l) => [...l, { kind: 'note', text: `Switched to ${PROVIDER_LABELS[m.provider].name} · ${m.model}` }]);
    }
    setModel(m);
    rememberModel(session.userId, m);
  };

  const makeDefault = (m: ModelChoice) => {
    const next = { ...(settings ?? { allowSampleRows: false }), defaultModel: m };
    setSettings(next);
    saveAiSettings(next).catch(() => undefined);
  };

  const newChat = () => {
    if (pending) finishPending('discarded');
    setItems([]);
  };

  // another connected provider's recommended model (offered when this one is rate-limited)
  const alternative = connected.find((g) => g.id !== model?.provider && g.recommended);

  if (loadError) return <div className="alert error">{loadError}</div>;
  if (groups && !connected.length) {
    return (
      <div className="ai-empty" data-testid="assistant-empty">
        <div className="big" aria-hidden>
          ✦
        </div>
        <strong>The assistant needs an AI provider</strong>
        <p className="muted small">Connect Gemini, Groq or OpenRouter with an API key. It takes about a minute.</p>
        <a className="btn ai-primary sm" href="#/settings/ai">
          Open AI settings
        </a>
      </div>
    );
  }

  return (
    <div className="assistant" data-testid="assistant">
      <div className="assistant-head">
        <ModelPicker groups={groups} value={model} onChange={switchModel} onRefresh={() => load(true)} onMakeDefault={makeDefault} />
        <button className="btn ghost sm" onClick={newChat} disabled={!items.length || busy !== null}>
          New chat
        </button>
      </div>

      <div className="chat" aria-live="polite">
        {!items.length && (
          <div className="msg-ai">
            <div className="who">
              <span className="ai">✦</span> Assistant
            </div>
            I can <strong>add, change or remove</strong> columns and rules in this template. I only see its definition, not your uploads. Nothing changes until
            you press <strong>Apply</strong>, and nothing is saved until you save the template.
            {mode === 'edit' && (
              <div className="suggest-chips mt-s">
                {EDIT_SUGGESTIONS.map((s) => (
                  <button key={s} type="button" onClick={() => setInput(s)}>
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {items.map((it, idx) => {
          if (it.kind === 'user') return <div key={idx} className="msg-user">{it.text}</div>;
          if (it.kind === 'note') return <div key={idx} className="msg-note">· · · {it.text} · · ·</div>;
          if (it.kind === 'error') return <ErrorItem key={idx} item={it} now={now} busy={busy !== null} onRetry={() => send(it.request, { repeat: true })} alternative={alternative} onSwitch={switchModel} />;
          return (
            <div key={idx} className="msg-ai">
              <div className="who">
                <span className="ai">✦</span> {it.by}
                {it.ms !== undefined && ` · ${(it.ms / 1000).toFixed(1)} s`}
              </div>
              {it.text}
              {it.suggestion && (
                <SuggestionCard
                  s={it.suggestion}
                  live={idx === pendingIndex}
                  stale={idx === pendingIndex ? stale.map((x) => ({ index: it.suggestion!.response.changes.indexOf(selectedChanges![x.i]), reason: x.r.status === 'skipped' ? x.r.reason : '' })) : []}
                  onToggle={(i) => updatePending((s) => ({ ...s, selected: toggleChange(s.selected, i, s.response.changes) }))}
                  onConfirmText={(t) => updatePending((s) => ({ ...s, confirmText: t }))}
                  onApply={apply}
                  onDiscard={() => {
                    finishPending('discarded');
                    setItems((l) => [...l, { kind: 'note', text: 'Suggestion discarded' }]);
                  }}
                  onAskAgain={() => {
                    const lastUser = [...items].reverse().find((i) => i.kind === 'user');
                    if (lastUser) send((lastUser as { text: string }).text, { repeat: true });
                  }}
                />
              )}
            </div>
          );
        })}

        {busy && (
          <div className="row gap" data-testid="assistant-busy">
            <span className="spin ai" aria-hidden />
            <span>
              {providerName} is drafting changes… <span className="muted">{elapsed(busy.since, now)}</span>
            </span>
            <button className="btn sm" onClick={() => busy.ctl.abort()}>
              Cancel
            </button>
          </div>
        )}
        <div ref={chatEnd} />
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
      >
        <textarea
          aria-label="Message the assistant"
          placeholder={pending ? 'Ask for more changes…' : 'Describe a change, e.g. "make created_at optional"…'}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(input);
            }
          }}
          maxLength={2000}
        />
        <div className="row between mt-s">
          <span className="muted small">
            Sends the template definition to <strong>{providerName}</strong>. No upload data.
          </span>
          <button className="btn sm ai-primary" type="submit" disabled={!input.trim() || !model || busy !== null}>
            Send
          </button>
        </div>
      </form>
    </div>
  );
}

function SuggestionCard({
  s,
  live,
  stale,
  onToggle,
  onConfirmText,
  onApply,
  onDiscard,
  onAskAgain,
}: {
  s: Suggestion;
  live: boolean;
  stale: { index: number; reason: string }[];
  onToggle: (i: number) => void;
  onConfirmText: (t: string) => void;
  onApply: () => void;
  onDiscard: () => void;
  onAskAgain: () => void;
}) {
  const r = s.response;
  const chosen = s.selected.filter(Boolean).length;
  const usable = chosen - stale.length;
  const needsConfirm = r.confirm !== null && s.confirmText.trim().toUpperCase() !== CONFIRM_WORD;
  const warningsFor = (i: number) => r.warnings.filter((w) => w.change === i);
  return (
    <div className={`suggestion${live ? '' : ' done'}`} data-testid="suggestion">
      <div className="suggestion-head">
        <span>Suggested changes · {r.changes.length}</span>
        {live ? <span className="ai-tag ok">✓ Passes template checks</span> : <span className="ai-tag">{s.status === 'applied' ? `Applied (${s.applied})` : 'Discarded'}</span>}
      </div>
      {r.changes.map((c, i) => {
        const t = describeChange(c, r.diff);
        const skipped = stale.find((x) => x.index === i);
        return (
          <div key={i}>
            <div className={`change${skipped ? ' skipped' : ''}`}>
              <input type="checkbox" aria-label={`Include change ${i + 1}: ${t.title}`} checked={s.selected[i]} disabled={!live} onChange={() => onToggle(i)} />
              <span className={`op ${t.kind}`} aria-hidden>
                {t.kind === 'add' ? '+' : t.kind === 'del' ? '−' : '~'}
              </span>
              <div>
                <strong>{t.title}</strong>
                <div className="detail">{skipped ? `No longer applies: ${skipped.reason}` : t.detail}</div>
              </div>
            </div>
            {warningsFor(i).map((w, j) => (
              <div key={j} className="change warning">
                ⚠ {w.message}
              </div>
            ))}
          </div>
        );
      })}
      {r.warnings
        .filter((w) => w.change === null)
        .map((w, j) => (
          <div key={`g${j}`} className="change warning">
            ⚠ {w.message}
          </div>
        ))}
      {live && stale.length > 0 && (
        <div className="change warning" role="alert">
          You edited the template after this suggestion. {stale.length} of {chosen} change{chosen === 1 ? '' : 's'} no longer appl{stale.length === 1 ? 'ies' : 'y'}.
        </div>
      )}
      {live && r.confirm && (
        <div className="confirm-box">
          <span>
            <strong>{r.confirm}</strong> Type {CONFIRM_WORD} to confirm, or untick the changes you don't want.
          </span>
          <input aria-label={`Type ${CONFIRM_WORD} to confirm`} value={s.confirmText} onChange={(e) => onConfirmText(e.target.value)} />
        </div>
      )}
      {live && (
        <div className="suggestion-foot">
          <button className="btn sm ai-primary" onClick={onApply} disabled={usable < 1 || needsConfirm}>
            {stale.length ? `Apply the other ${usable}` : `Apply ${usable} change${usable === 1 ? '' : 's'}`}
          </button>
          <button className="btn sm" onClick={onDiscard}>
            Discard
          </button>
          {stale.length > 0 && (
            <button className="btn sm" onClick={onAskAgain}>
              Ask again
            </button>
          )}
          {!stale.length && r.changes.length > 1 && <span className="muted small">Untick a change to skip it</span>}
        </div>
      )}
      {(r.repaired || r.notes.length > 0) && (
        <div className="change">
          <div className="detail">
            {r.repaired && <div>↻ The first answer failed a check and was corrected automatically.</div>}
            {r.notes.map((n, i) => (
              <div key={i}>Adjusted: {n}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ErrorItem({
  item,
  now,
  busy,
  onRetry,
  alternative,
  onSwitch,
}: {
  item: Extract<Item, { kind: 'error' }>;
  now: number;
  busy: boolean;
  onRetry: () => void;
  alternative: AiModelGroup | undefined;
  onSwitch: (m: ModelChoice) => void;
}) {
  // `now` may predate the error until the clock ticks once
  const wait = item.retryAfterS === null ? 0 : Math.max(0, Math.ceil(item.retryAfterS - (Math.max(now, item.at) - item.at) / 1000));
  const limited = item.code === 'ai_rate_limit' || item.code === 'ai_request_limit';
  const keyProblem = item.code === 'ai_auth' || item.code === 'ai_no_credits';
  const modelProblem = ['ai_invalid_output', 'ai_not_connected', 'ai_model_not_found', 'ai_model_not_allowed', 'ai_unsupported_format'].includes(item.code);
  return (
    <div className="msg-ai" data-testid="assistant-error">
      <div className={`alert ${limited ? 'warn' : 'error'}`} role="alert">
        {item.message}
      </div>
      <div className="row gap wrap">
        {keyProblem ? (
          <a className="btn sm" href="#/settings/ai">
            Update key in Settings
          </a>
        ) : item.code === 'ai_request_limit' ? null : (
          <button className="btn sm" onClick={onRetry} disabled={busy || wait > 0}>
            {wait > 0 ? `Retry in ${wait} s` : 'Try again'}
          </button>
        )}
        {item.code === 'ai_rate_limit' && alternative && (
          <button className="btn sm ai-outline" onClick={() => onSwitch({ provider: alternative.id, model: alternative.recommended! })}>
            Use {alternative.name} · {alternative.recommended}
          </button>
        )}
        {modelProblem && <span className="muted small">You can choose another model above.</span>}
      </div>
    </div>
  );
}
