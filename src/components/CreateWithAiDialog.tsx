import { useEffect, useMemo, useRef, useState } from 'react';
import Papa from 'papaparse';
import type { Session } from '../types';
import { ApiError } from '../lib/api';
import {
  PROVIDER_LABELS,
  assistTemplate,
  chooseModel,
  describeRule,
  getAiModels,
  getAiSettings,
  recordAiOutcome,
  rememberModel,
  rememberedModel,
  setAiHandoff,
  type AiModelGroup,
  type AiSettings,
  type ModelChoice,
  type TemplateAssistResponse,
} from '../lib/ai';
import { applyToDraft, draftToShape } from '../lib/aiChanges';
import { TYPE_DEFS } from '../lib/columnTypes';
import type { DraftTemplate } from '../lib/templateDraft';
import { navigate } from '../router';
import { ModelPicker } from './ModelPicker';

/** Rows the assistant may see from a sample file (only if the user allowed it, plan §3). */
export const SAMPLE_ROWS = 20;
const MAX_SAMPLE_BYTES = 5 * 1024 * 1024;

const EMPTY: DraftTemplate = { name: '', description: '', hasHeaderRow: true, allowExtraColumns: true, columns: [] };

interface Sample {
  file: string;
  size: number;
  headers: string[];
  rows: string[][];
  rowCount: number;
}

async function readSample(file: File): Promise<Sample> {
  if (file.size > MAX_SAMPLE_BYTES) throw new Error('Use a sample file of at most 5 MB.');
  const parsed = Papa.parse<string[]>(await file.text(), { skipEmptyLines: 'greedy' });
  const [headers, ...rows] = parsed.data;
  if (!headers?.length) throw new Error('That file has no header row.');
  return { file: file.name, size: file.size, headers: headers.map((h) => h.trim()), rows: rows.slice(0, SAMPLE_ROWS), rowCount: rows.length };
}

const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** "✦ Create with AI" (screen 16): a description and an optional sample CSV become an unsaved draft in the builder. */
export function CreateWithAiDialog({ session, onClose }: { session: Session; onClose: () => void }) {
  const [groups, setGroups] = useState<AiModelGroup[] | null>(null);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [model, setModel] = useState<ModelChoice | null>(null);
  const [description, setDescription] = useState('');
  const [sample, setSample] = useState<Sample | null>(null);
  const [sendRows, setSendRows] = useState(false);
  const [busy, setBusy] = useState<AbortController | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ res: TemplateAssistResponse; message: string } | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    Promise.all([getAiModels(), getAiSettings()])
      .then(([g, s]) => {
        setGroups(g);
        setSettings(s);
        setModel(chooseModel(g, rememberedModel(session.userId), s.defaultModel));
      })
      .catch((e) => setError(e.message));
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
    };
  }, [session.userId]);

  const draftResult = useMemo(() => (result ? applyToDraft(EMPTY, result.res.changes) : null), [result]);
  const connected = groups?.some((g) => g.state !== 'not_connected');
  const provider = model ? PROVIDER_LABELS[model.provider].name : 'the AI provider';
  const rowsAllowed = settings?.allowSampleRows ?? false;

  const pickFile = async (file: File | undefined) => {
    setError('');
    setSendRows(false);
    if (!file) return setSample(null);
    try {
      setSample(await readSample(file));
    } catch (e) {
      setSample(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const generate = async () => {
    if (!model || busy) return;
    const message = description.trim() || `Create a template for ${sample ? sample.file : 'this kind of file'}.`;
    const ctl = new AbortController();
    setBusy(ctl);
    setError('');
    try {
      const res = await assistTemplate(
        {
          provider: model.provider,
          model: model.model,
          mode: 'create',
          draft: draftToShape(EMPTY),
          message,
          sample: sample ? { file: sample.file, headers: sample.headers, ...(sendRows && rowsAllowed ? { rows: sample.rows } : {}) } : undefined,
        },
        ctl.signal,
      );
      rememberModel(session.userId, model);
      if (result) recordAiOutcome(result.res.requestId, 0, result.res.changes.length); // the previous one was regenerated
      setResult({ res, message });
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'cancelled')) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const open = () => {
    if (!result || !draftResult) return;
    const { res, message } = result;
    recordAiOutcome(res.requestId, res.changes.length, 0);
    setAiHandoff({
      draft: draftResult.draft,
      conversation: [
        { role: 'user', text: message },
        { role: 'assistant', text: res.reply, by: `${PROVIDER_LABELS[res.provider].name} · ${res.model}` },
      ],
      requestIds: [res.requestId],
    });
    navigate('/templates/new');
  };

  const sentLine = sample
    ? `your description and the ${sample.headers.length} column headers of ${sample.file}.${sendRows && rowsAllowed ? ` Also the first ${Math.min(SAMPLE_ROWS, sample.rowCount)} rows.` : ' No rows.'}`
    : 'your description.';

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div
        ref={dialog}
        className="modal ai-create"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-create-title"
        onKeyDown={(e) => e.key === 'Escape' && !busy && onClose()}
      >
        <div className="ai-create-head">
          <h2 id="ai-create-title">
            <span className="ai">✦</span> Create a template with AI
          </h2>
          <button className="icon-btn" aria-label="Close" onClick={onClose} disabled={busy !== null}>
            ✕
          </button>
        </div>

        {groups && !connected ? (
          <div className="ai-empty">
            <div className="big" aria-hidden>
              ✦
            </div>
            <strong>Connect an AI provider first</strong>
            <a className="btn ai-primary sm" href="#/settings/ai">
              Open AI settings
            </a>
          </div>
        ) : (
          <div className="ai-create-body">
            <div>
              <label className="field">
                <span>What will these files contain?</span>
              </label>
              <textarea
                aria-label="What will these files contain?"
                placeholder="e.g. Monthly lead export from our CRM. One row per lead: email (required, unique), full name, company, country as a 2-letter code…"
                value={description}
                maxLength={2000}
                onChange={(e) => setDescription(e.target.value)}
              />
              <div className="field">
                <span>Sample CSV (optional)</span>
                {sample ? (
                  <div className="file-pill row gap" data-testid="sample-file">
                    <span className="htype">CSV</span>
                    <div style={{ flex: 1 }}>
                      <strong>{sample.file}</strong>
                      <div className="muted small">
                        {mb(sample.size)} · {sample.headers.length} columns · {sample.rowCount.toLocaleString()} rows (read in your browser)
                      </div>
                    </div>
                    <button className="btn ghost sm" onClick={() => pickFile(undefined)}>
                      Remove
                    </button>
                  </div>
                ) : (
                  <input type="file" accept=".csv,text/csv" aria-label="Sample CSV" onChange={(e) => pickFile(e.target.files?.[0])} />
                )}
                {sample && (
                  <label className="check small mt-s">
                    <input type="checkbox" checked={sendRows} disabled={!rowsAllowed} onChange={(e) => setSendRows(e.target.checked)} />
                    Also send the first {SAMPLE_ROWS} rows for better type and rule suggestions
                  </label>
                )}
                {sample && !rowsAllowed && (
                  <span className="muted small">
                    Sending rows is off in <a href="#/settings/ai">Settings</a>.
                  </span>
                )}
              </div>
              <div className="field">
                <span>Model</span>
                <ModelPicker groups={groups} value={model} onChange={setModel} align="left" />
              </div>
              <div className="alert info small" data-testid="sent-line">
                Sent to <strong>{provider}</strong>: {sentLine}
              </div>
              <div className="row gap">
                <button className="btn ai-primary" onClick={generate} disabled={!model || busy !== null || (!description.trim() && !sample)}>
                  {result ? '↻ Regenerate' : '✦ Suggest a template'}
                </button>
                {busy && (
                  <>
                    <span className="spin ai" aria-hidden />
                    <button className="btn sm" onClick={() => busy.abort()}>
                      Cancel
                    </button>
                  </>
                )}
              </div>
              {error && (
                <div className="alert error" role="alert">
                  {error}
                </div>
              )}
            </div>

            <div>
              {!result ? (
                <p className="muted">Describe the file, add a sample if you have one, and the suggested template appears here. Nothing is saved yet.</p>
              ) : (
                <SuggestedTemplate res={result.res} draft={draftResult!.draft} />
              )}
            </div>
          </div>
        )}

        <div className="ai-create-foot">
          <span className="muted small">
            Nothing is saved yet. You'll review everything in the builder, then click <strong>Create template</strong>.
          </span>
          <div className="row gap">
            <button className="btn" onClick={onClose} disabled={busy !== null}>
              Cancel
            </button>
            <button className="btn primary" onClick={open} disabled={!result || busy !== null}>
              Open in builder →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SuggestedTemplate({ res, draft }: { res: TemplateAssistResponse; draft: DraftTemplate }) {
  const columns = res.diff.columns.filter((c) => c.status === 'added');
  return (
    <div data-testid="suggested-template">
      <div className="row between">
        <div>
          <div className="muted small strong">SUGGESTED TEMPLATE</div>
          <h3>{draft.name || 'Untitled template'}</h3>
        </div>
        <span className="ai-tag ok">✓ Passes template checks</span>
      </div>
      {draft.description && <p className="muted small">{draft.description}</p>}
      <p className="small">{res.reply}</p>
      <table className="list-table">
        <thead>
          <tr>
            <th>Column</th>
            <th>Type</th>
            <th>Req.</th>
            <th>Matches file header</th>
            <th>Rules</th>
          </tr>
        </thead>
        <tbody>
          {columns.map((d) => (
            <tr key={d.key}>
              <td className="strong">{d.column.name}</td>
              <td className="nowrap">
                <span className={`htype t-${d.column.type}`}>{TYPE_DEFS[d.column.type].icon}</span> {TYPE_DEFS[d.column.type].label}
                {d.column.type === 'multiselect' && <span className="muted small"> split by {d.column.delimiter}</span>}
              </td>
              <td>{d.column.required ? '✓' : ''}</td>
              <td className="small">{d.column.aliases.join(', ') || <span className="muted">–</span>}</td>
              <td className="small">{d.column.rules.map((r) => describeRule(r)).join(' · ') || <span className="muted">–</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {res.warnings.map((w, i) => (
        <div key={i} className="alert warn small mt-s">
          ⚠ {w.message}
        </div>
      ))}
      {res.notes.map((n, i) => (
        <div key={i} className="muted small">
          Adjusted: {n}
        </div>
      ))}
    </div>
  );
}
