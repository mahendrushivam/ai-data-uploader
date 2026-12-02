import { useEffect, useMemo, useState } from 'react';
import type { Session } from '../types';
import { COLUMN_TYPES, MULTI_DELIMITERS } from '@datadesk/shared/rules';
import { DELIMITERS, TYPE_DEFS } from '../lib/columnTypes';
import { ApiError } from '../lib/api';
import { createTemplate, getTemplate, saveTemplate } from '../lib/templates';
import {
  columnHasErrors,
  emptyTemplate,
  fromTemplate,
  newColumn,
  validateDraft,
  withType,
  type DraftColumn,
  type DraftTemplate,
} from '../lib/templateDraft';
import { navigate } from '../router';
import { TopBar } from '../components/TopBar';
import { RulesPanel } from '../components/RulesPanel';
import { Field } from '../components/Field';
import type { TemplateChange } from '@datadesk/shared/templateChanges';
import { clearAiHandoff, peekAiHandoff, useAiAvailable } from '../lib/ai';
import { applyToDraft, draftToShape } from '../lib/aiChanges';
import { AssistantPanel } from '../components/AssistantPanel';
import { DiffTable } from '../components/DiffTable';

/** Create (id undefined) or edit a template. Saving an existing template creates its next version. */
export function TemplateEditorPage({ id, session, onLogout }: { id?: string; session: Session; onLogout: () => void }) {
  // A draft made with "Create with AI" arrives here (new templates only), with its conversation.
  const [handoff] = useState(() => (id ? null : peekAiHandoff()));
  const [draft, setDraft] = useState<DraftTemplate | null>(id ? null : (handoff?.draft ?? emptyTemplate()));
  const aiOn = useAiAvailable();
  const [tab, setTab] = useState<'rules' | 'assistant'>(handoff ? 'assistant' : 'rules');
  /** changes of a pending suggestion, previewed in the table (screen 14) */
  const [preview, setPreview] = useState<TemplateChange[] | null>(null);
  /** drafts before each Apply (Undo), with the request that was applied */
  const [undo, setUndo] = useState<{ draft: DraftTemplate; requestId: string }[]>([]);
  const [applied, setApplied] = useState<string | null>(null);
  /** assistant requests whose suggestions are in this draft (saved with it: template_versions.ai_assist) */
  const [aiRequestIds, setAiRequestIds] = useState<string[]>(handoff?.requestIds ?? []);
  /** columns the assistant touched in this session (✦ markers) */
  const [touched, setTouched] = useState<Set<string>>(() => new Set(handoff ? draftToShape(handoff.draft).columns.map((c) => c.key) : []));
  const [version, setVersion] = useState<number | null>(null);
  const [selected, setSelected] = useState(0);
  // After the first save attempt, problems are re-checked live as the user edits, so fixed ones disappear.
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (handoff) clearAiHandoff();
  }, [handoff]);

  const previewResult = useMemo(() => (preview && draft ? applyToDraft(draft, preview) : null), [preview, draft]);

  useEffect(() => {
    if (!id) return;
    getTemplate(id)
      .then((t) => {
        setDraft(fromTemplate(t));
        setVersion(t.version);
      })
      .catch((e) => setLoadError(e.message));
  }, [id]);

  const errors = useMemo(
    () => ({ ...(attempted && draft ? (validateDraft(draft) as { errors?: Record<string, string> }).errors ?? {} : {}), ...serverErrors }),
    [attempted, draft, serverErrors],
  );

  if (loadError || !draft) {
    return (
      <div className="page">
        <TopBar session={session} onLogout={onLogout} />
        <main className="container">
          {loadError ? (
            <div className="not-found">
              <div className="empty-icon">⌕</div>
              <h2>{loadError}</h2>
              <p className="muted">It may have been deleted, or it belongs to another account.</p>
              <a className="btn primary" href="#/templates">
                ← Back to Templates
              </a>
            </div>
          ) : (
            <p className="muted">Loading…</p>
          )}
        </main>
      </div>
    );
  }

  const set = (patch: Partial<DraftTemplate>) => {
    setDraft({ ...draft, ...patch });
    setServerErrors({}); // server errors refer to what was sent; the live check takes over
  };
  const setColumn = (i: number, patch: Partial<DraftColumn>) =>
    set({ columns: draft.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const move = (i: number, by: -1 | 1) => {
    const cols = [...draft.columns];
    [cols[i], cols[i + by]] = [cols[i + by], cols[i]];
    set({ columns: cols });
    if (selected === i) setSelected(i + by);
    else if (selected === i + by) setSelected(i);
  };
  const remove = (i: number) => {
    set({ columns: draft.columns.filter((_, j) => j !== i) });
    setSelected(Math.max(0, Math.min(selected, draft.columns.length - 2)));
  };

  /** The assistant's Apply: the suggestion goes into the draft (not saved), with one Undo step. */
  const applySuggestion = (changes: TemplateChange[], requestId: string) => {
    const r = applyToDraft(draft, changes);
    const n = r.results.filter((x) => x.status === 'applied').length;
    setUndo([...undo, { draft, requestId }]);
    set({ ...r.draft });
    setTouched(new Set([...touched, ...r.touched]));
    setAiRequestIds([...aiRequestIds, requestId]);
    setPreview(null);
    setSelected(Math.min(selected, Math.max(0, r.draft.columns.length - 1)));
    const { added, removed, changed } = r.diff.counts;
    const summary = [added && `${added} added`, changed && `${changed} changed`, removed && `${removed} removed`].filter(Boolean).join(', ');
    setApplied(`${n} change${n === 1 ? '' : 's'} applied to your draft${summary ? ` (${summary})` : ''}.`);
    return { applied: n };
  };
  const undoApply = () => {
    const last = undo[undo.length - 1];
    set({ ...last.draft });
    setUndo(undo.slice(0, -1));
    setAiRequestIds(aiRequestIds.filter((r) => r !== last.requestId));
    setSelected(Math.min(selected, Math.max(0, last.draft.columns.length - 1)));
    setApplied(undo.length > 1 ? 'Undone. The previous suggestion is still applied.' : null);
  };
  const columnKeys = draftToShape(draft).columns.map((c) => c.key);

  const save = async () => {
    setSaveError('');
    setAttempted(true);
    const checked = validateDraft(draft);
    if (!checked.ok) {
      const firstColumn = Object.keys(checked.errors).map((k) => /^columns\.(\d+)/.exec(k)?.[1]).find(Boolean);
      if (firstColumn !== undefined) setSelected(Number(firstColumn));
      return;
    }
    setSaving(true);
    try {
      if (id) await saveTemplate(id, checked.input, aiRequestIds);
      else await createTemplate(checked.input, aiRequestIds);
      navigate('/templates');
    } catch (e) {
      if (e instanceof ApiError && Object.keys(e.fields).length) setServerErrors(e.fields);
      else setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const errorCount = Object.keys(errors).length;
  const current = draft.columns[selected];

  return (
    <div className="page">
      <TopBar session={session} onLogout={onLogout} />
      <main className="container builder">
        <div className="page-head">
          <div className="row gap wrap" style={{ alignItems: 'flex-start' }}>
            <Field
              compact
              label="Template name"
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="e.g. Support tickets"
              autoFocus={!id}
              error={errors.name}
            />
            <Field
              compact
              label="Description (optional)"
              style={{ minWidth: 480 }}
              value={draft.description}
              onChange={(e) => set({ description: e.target.value })}
            />
          </div>
          <div className="row gap">
            {version !== null && <span className="muted small">Current: v{version}</span>}
            <button className="btn" onClick={() => navigate('/templates')}>
              Cancel
            </button>
            <button
              className="btn primary"
              onClick={save}
              disabled={saving || preview !== null}
              title={preview ? 'Apply or discard the suggestion first' : undefined}
            >
              {saving ? 'Saving…' : version !== null ? `Save as v${version + 1}` : 'Create template'}
            </button>
          </div>
        </div>

        {errorCount > 0 && (
          <div className="alert error mb">
            Fix the highlighted problem{errorCount === 1 ? '' : 's'} ({errorCount}) before saving.
            {errors.columns && ` ${errors.columns}`}
          </div>
        )}
        {saveError && <div className="alert error mb">{saveError}</div>}

        <div className="row gap wrap mb">
          <label className="check">
            <input type="checkbox" checked={draft.hasHeaderRow} onChange={(e) => set({ hasHeaderRow: e.target.checked })} />
            First row contains column names
          </label>
          <label className="inline">
            Columns in the file that aren't in this template:
            <select value={draft.allowExtraColumns ? 'ignore' : 'reject'} onChange={(e) => set({ allowExtraColumns: e.target.value === 'ignore' })}>
              <option value="ignore">Ignore them</option>
              <option value="reject">Report an error</option>
            </select>
          </label>
        </div>

        {previewResult && (
          <div className="alert ai row between wrap" data-testid="preview-banner">
            <span>
              <strong>✦ Previewing {preview!.length} suggested change{preview!.length === 1 ? '' : 's'}.</strong> They aren't in your draft yet. Apply or discard
              them in the assistant panel.
            </span>
            <span className="diff-legend" aria-hidden>
              <span>
                <i style={{ background: 'var(--green)' }} />
                added
              </span>
              <span>
                <i style={{ background: '#e0a030' }} />
                changed
              </span>
              <span>
                <i style={{ background: 'var(--red)' }} />
                removed
              </span>
            </span>
          </div>
        )}
        {applied && !previewResult && (
          <div className="alert ok row between" role="status">
            <span>
              ✓ <strong>{applied}</strong> Nothing is saved until you click <strong>{version !== null ? `Save as v${version + 1}` : 'Create template'}</strong>.
            </span>
            {undo.length > 0 && (
              <button className="btn sm" onClick={undoApply}>
                ↶ Undo
              </button>
            )}
          </div>
        )}

        <div className={`builder-layout${aiOn ? ' with-ai' : ''}`}>
          <section className="table-card">
            {previewResult ? (
              <DiffTable diff={previewResult.diff} />
            ) : (
            <>
            <table className="list-table builder-table">
              <thead>
                <tr>
                  <th className="c-move" />
                  <th className="c-name">Column name</th>
                  <th className="c-type">Type</th>
                  <th className="c-req">Required</th>
                  <th className="c-alias">Also matches headers</th>
                  <th className="c-rules">Rules</th>
                  <th className="c-del" />
                </tr>
              </thead>
              <tbody>
                {draft.columns.map((c, i) => (
                  <tr
                    key={c.uid}
                    className={`${i === selected ? 'selected' : ''}${columnHasErrors(errors, i) ? ' has-error' : ''}`}
                    onClick={() => setSelected(i)}
                  >
                    <td className="muted">
                      <button className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={(e) => (e.stopPropagation(), move(i, -1))}>
                        ↑
                      </button>
                      <button className="icon-btn" aria-label="Move down" disabled={i === draft.columns.length - 1} onClick={(e) => (e.stopPropagation(), move(i, 1))}>
                        ↓
                      </button>
                    </td>
                    <td>
                      <div className="row">
                        <input aria-label={`Column ${i + 1} name`} value={c.name} placeholder="Column name" onChange={(e) => setColumn(i, { name: e.target.value })} />
                        {touched.has(columnKeys[i]) && (
                          <span className="ai-mark" title="Changed by the AI assistant" aria-label="Changed by the AI assistant">
                            ✦
                          </span>
                        )}
                      </div>
                      {(errors[`columns.${i}.name`] ?? errors[`columns.${i}.key`]) && (
                        <span className="field-error">{errors[`columns.${i}.name`] ?? errors[`columns.${i}.key`]}</span>
                      )}
                    </td>
                    <td>
                      <select aria-label={`Column ${i + 1} type`} value={c.type} onChange={(e) => setColumn(i, withType(c, e.target.value as DraftColumn['type']))}>
                        {COLUMN_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {TYPE_DEFS[t].icon} {TYPE_DEFS[t].label}
                          </option>
                        ))}
                      </select>
                      {c.type === 'multiselect' && (
                        <select aria-label={`Column ${i + 1} delimiter`} value={c.delimiter} onChange={(e) => setColumn(i, { delimiter: e.target.value })}>
                          {DELIMITERS.filter((d) => (MULTI_DELIMITERS as readonly string[]).includes(d.value)).map((d) => (
                            <option key={d.value} value={d.value}>
                              split by {d.label}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td>
                      <input type="checkbox" aria-label={`Column ${i + 1} required`} checked={c.required} onChange={(e) => setColumn(i, { required: e.target.checked })} />
                    </td>
                    <td>
                      <input
                        aria-label={`Column ${i + 1} aliases`}
                        placeholder="e.g. Ticket #, id"
                        value={c.aliasesText}
                        onChange={(e) => setColumn(i, { aliasesText: e.target.value })}
                      />
                    </td>
                    <td>
                      <button className={`chip rules-chip${columnHasErrors(errors, i) ? ' bad' : ''}`} onClick={() => setSelected(i)}>
                        {c.rules.length ? `${c.rules.length} rule${c.rules.length === 1 ? '' : 's'}` : 'Add rules'}
                      </button>
                    </td>
                    <td>
                      <button
                        className="icon-btn danger"
                        aria-label={`Remove column ${i + 1}`}
                        disabled={draft.columns.length === 1}
                        onClick={(e) => (e.stopPropagation(), remove(i))}
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="builder-foot">
              <button
                className="btn sm"
                onClick={() => {
                  set({ columns: [...draft.columns, newColumn()] });
                  setSelected(draft.columns.length);
                }}
              >
                + Add column
              </button>
            </div>
            </>
            )}
          </section>

          {(current || aiOn) && (
            <aside className="table-card rules-aside">
              {aiOn && (
                <div className="aside-tabs" role="tablist">
                  <button role="tab" aria-selected={tab === 'rules'} className={tab === 'rules' ? 'on' : ''} onClick={() => setTab('rules')}>
                    Rules
                  </button>
                  <button role="tab" aria-selected={tab === 'assistant'} className={tab === 'assistant' ? 'on ai' : ''} onClick={() => setTab('assistant')}>
                    ✦ AI assistant
                  </button>
                </div>
              )}
              {current && (
                <div hidden={aiOn === true && tab !== 'rules'}>
                  <div className="muted small strong">RULES FOR</div>
                  <h3>{current.name.trim() || `Column ${selected + 1}`}</h3>
                  <RulesPanel
                    column={current}
                    prefix={`columns.${selected}`}
                    errors={errors}
                    onChange={(rules) => setColumn(selected, { rules })}
                  />
                </div>
              )}
              {aiOn && (
                // Kept mounted while the Rules tab is shown, so the conversation survives switching tabs.
                <div hidden={tab !== 'assistant'}>
                  <AssistantPanel
                    session={session}
                    mode={id ? 'edit' : 'create'}
                    templateId={id}
                    draft={draft}
                    onPreview={setPreview}
                    onApply={applySuggestion}
                    initialConversation={handoff?.conversation}
                  />
                </div>
              )}
            </aside>
          )}
        </div>

        {version !== null && (
          <div className="alert info mt">
            Saving creates <strong>version {version + 1}</strong>. Uploads already checked with earlier versions keep their results.
            {aiRequestIds.length > 0 && ' It will be marked ✦ AI-assisted, with the models that helped.'}
          </div>
        )}
        {version === null && aiRequestIds.length > 0 && (
          <div className="alert info mt">The new template will be marked ✦ AI-assisted, with the models that helped.</div>
        )}
      </main>
    </div>
  );
}
