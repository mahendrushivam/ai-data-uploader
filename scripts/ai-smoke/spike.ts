/**
 * Runs the smoke test for each provider: key check, model list, the cases, and error probes; produces a
 * markdown report. Each case runs the SAME pipeline as POST /api/ai/template-assist (server/src/ai/assist.ts:
 * prompt → model → normalise → apply → check → one repair round), so the report shows what users would get.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { WIRE_JSON_SCHEMA } from '@datadesk/shared/aiWire';
import type { AiErrorCode } from '@datadesk/shared/api';
import { buildSystemPrompt } from '@datadesk/shared/aiPrompt';
import { runAssist, type AssistOutcome } from '../../server/src/ai/assist.js';
import { catalogEntry, temperatureFor, type ListedModel } from '../../server/src/ai/catalog.js';
import { AiError } from '../../server/src/ai/errors.js';
import { createAiHttp, type AiHttp, type Exchange } from '../../server/src/ai/http.js';
import { generate } from '../../server/src/ai/providers/adapter.js';
import { re2Compiler } from '../../server/src/re2.js';
import { describeAnswer, missingExpectations, type LoadedCase } from './cases';
import { DEFAULT_MODELS, PROBE_INVALID_KEY, PROBE_RATE_LIMIT_MODEL, PROBE_UNKNOWN_MODEL, PROVIDER_NAMES, adapterFor, type ProviderId } from './providers';

/** M0 bar (plan §5): the candidate model passes at least 4 of the 5 cases (after the repair round, as users see it). */
export const PASS_BAR = 4;

export interface SpikeOptions {
  mode: 'mock' | 'real';
  providers: { id: ProviderId; key: string; baseUrl: string; model?: string }[];
  /** providers not run, with the reason (e.g. "no GROQ_API_KEY") */
  skipped?: { id: ProviderId; reason: string }[];
  cases: LoadedCase[];
  timeoutMs?: number;
  maxOutputTokens?: number;
  /** write every HTTP exchange (key removed) to <recordTo(provider)>/<name>.json */
  recordTo?: (provider: ProviderId) => URL;
  /** add every raw answer to the report */
  showAnswers?: boolean;
  /** run the error probes (default true; the evaluation skips them: they test providers, not models) */
  probes?: boolean;
  /** evaluation mode (M7): adds a per-model summary and applies the Recommended bar */
  evaluation?: boolean;
  fetchImpl?: typeof fetch;
}

export interface CaseResult {
  caseId: string;
  /** the pipeline's outcome, or the provider error that stopped it */
  outcome: AssistOutcome | { error: AiError };
  missing: string[];
  pass: boolean;
  firstTry: boolean;
}

export interface ProbeResult {
  name: string;
  expected: AiErrorCode;
  got: AiErrorCode | 'ok';
  retryAfterS?: number | null;
}

export interface ProviderResult {
  id: ProviderId;
  model: string;
  /** median latency of the usable answers (ms) */
  medianMs: number | null;
  keyCheck: { ok: true } | { ok: false; error: AiError };
  models: { total: number; usable: ListedModel[] } | { error: AiError };
  modelListed: boolean | null;
  outputMode: ListedModel['outputMode'];
  cases: CaseResult[];
  probes: ProbeResult[];
  passed: number;
  passedFirstTry: number;
  meetsBar: boolean;
}

export interface SpikeReport {
  mode: 'mock' | 'real';
  results: ProviderResult[];
  skipped: { id: ProviderId; reason: string }[];
  ok: boolean;
  markdown: string;
}

export async function runSpike(opts: SpikeOptions): Promise<SpikeReport> {
  const results = await Promise.all(opts.providers.map((p) => runProvider(p, opts)));
  const ok = results.length > 0 && results.every((r) => (opts.evaluation ? !isRecommended(r) || rate(r.passed, r.cases.length) >= EVAL_BAR : r.meetsBar) && r.probes.every((pr) => pr.got === pr.expected));
  const skipped = opts.skipped ?? [];
  return { mode: opts.mode, results, skipped, ok, markdown: renderReport(opts, results, skipped) };
}

/** Runs fn; an AiError becomes a value, anything else is a bug and propagates. */
async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: AiError }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (e instanceof AiError) return { ok: false, error: e };
    throw e;
  }
}

async function runProvider(p: SpikeOptions['providers'][number], opts: SpikeOptions): Promise<ProviderResult> {
  const model = p.model ?? DEFAULT_MODELS[p.id];
  const adapter = adapterFor(p.id, p.baseUrl);
  const http = createAiHttp({
    fetch: opts.fetchImpl,
    timeoutMs: opts.timeoutMs ?? 45_000,
    retryDelayMs: opts.mode === 'mock' ? 0 : 1000,
    onExchange: opts.recordTo ? (_provider, e) => record(opts.recordTo!(p.id), e, p.key) : undefined,
  });
  /** Same HTTP, but recorded under another name (so one call never overwrites another's recording). */
  const named = (name: string): AiHttp => (req) => http({ ...req, name: req.name === 'repair' || req.name.endsWith('-json_object') ? `${name}-${req.name}` : name });

  const key = await attempt(() => adapter.testKey(http, p.key));
  const keyCheck = key.ok ? ({ ok: true } as const) : { ok: false as const, error: key.error };
  const list = await attempt(() => adapter.listModels(http, p.key));
  const models = list.ok ? { total: list.value.total, usable: list.value.listed.filter((m) => m.outputMode) } : { error: list.error };
  const listed = list.ok ? list.value.listed.find((m) => m.id === model) : undefined;
  const outputMode = listed?.outputMode ?? 'json_schema';

  const cases: CaseResult[] = [];
  for (const c of opts.cases) {
    const caseHttp = named(`case-${c.id}`);
    const r = await attempt(() =>
      runAssist(
        (req) => generate(adapter, caseHttp, p.key, { ...req, model, outputMode, temperature: temperatureFor(p.id, model), maxOutputTokens: opts.maxOutputTokens ?? 8192 }),
        { template: c.templateInput, request: c.prompt, sample: c.csv },
        { regex: re2Compiler },
      ),
    );
    if (!r.ok) {
      cases.push({ caseId: c.id, outcome: { error: r.error }, missing: [], pass: false, firstTry: false });
      continue;
    }
    const missing = r.value.ok ? missingExpectations(r.value.evaluation.changes, c.expect) : [];
    const pass = r.value.ok && !missing.length;
    cases.push({ caseId: c.id, outcome: r.value, missing, pass, firstTry: pass && r.value.ok && !r.value.repaired });
  }

  const probes: ProbeResult[] = [];
  if (opts.probes !== false) {
    const bad = await attempt(() => adapter.testKey(named('probe-invalid-key'), PROBE_INVALID_KEY));
    probes.push({ name: 'invalid key', expected: 'auth', got: bad.ok ? 'ok' : bad.error.code });
    const probeModel = async (name: string, modelId: string, expected: AiErrorCode) => {
      const r = await attempt(() =>
        adapter.generateOnce(named(`probe-${name.replace(/ /g, '-')}`), p.key, {
          model: modelId,
          system: buildSystemPrompt,
          user: 'Request: ping',
          schema: WIRE_JSON_SCHEMA,
          outputMode: 'json_object',
          temperature: null,
          maxOutputTokens: 16,
        }),
      );
      probes.push({ name, expected, got: r.ok ? 'ok' : r.error.code, ...(r.ok ? {} : { retryAfterS: r.error.retryAfterS }) });
    };
    await probeModel('unknown model', PROBE_UNKNOWN_MODEL, 'model_not_found');
    if (opts.mode === 'mock') await probeModel('rate limit', PROBE_RATE_LIMIT_MODEL, 'rate_limit');
  }

  const passed = cases.filter((c) => c.pass).length;
  const times = cases.flatMap((c) => ('error' in c.outcome || !c.outcome.ok ? [] : [c.outcome.usage.latencyMs])).sort((a, b) => a - b);
  return {
    id: p.id,
    model,
    medianMs: times.length ? times[Math.floor((times.length - 1) / 2)] : null,
    keyCheck,
    models,
    modelListed: list.ok ? Boolean(listed?.outputMode) : null,
    outputMode,
    cases,
    probes,
    passed,
    passedFirstTry: cases.filter((c) => c.firstTry).length,
    meetsBar: passed >= Math.min(PASS_BAR, opts.cases.length),
  };
}

/** M7: a model keeps the "Recommended" tag only if at least 90% of the evaluation passes (after the repair round). */
export const EVAL_BAR = 0.9;
const rate = (n: number, of: number) => (of ? n / of : 0);
const pct = (n: number, of: number) => `${Math.round(100 * rate(n, of))}%`;
const isRecommended = (r: ProviderResult) => catalogEntry(r.id, r.model)?.tags.includes('recommended') ?? false;
const tagsOf = (r: ProviderResult) => catalogEntry(r.id, r.model)?.tags.join(', ').replace(/_/g, ' ') || '–';

function renderEvaluation(results: ProviderResult[]): string[] {
  const out = ['## Evaluation', '', `A model keeps the **Recommended** tag only if at least ${EVAL_BAR * 100}% of the cases pass (after the repair round).`, ''];
  out.push('| Provider | Model | Tags | Cases | Valid first try | Passed (after repair) | Median latency | Recommended bar |', '|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const n = r.cases.length;
    const bar = isRecommended(r) ? (rate(r.passed, n) >= EVAL_BAR ? '✓' : '✗ below 90%') : 'n/a';
    out.push(`| ${PROVIDER_NAMES[r.id]} | \`${r.model}\` | ${tagsOf(r)} | ${n} | ${pct(r.passedFirstTry, n)} | ${pct(r.passed, n)} | ${r.medianMs === null ? '–' : `${r.medianMs} ms`} | ${bar} |`);
  }
  return [...out, ''];
}

// ---------------------------------------------------------------- recording

/** Removes the key from everything that is written. Request headers (where keys travel) are never recorded. */
export const scrub = (value: unknown, key: string): unknown => (key ? JSON.parse(JSON.stringify(value).split(key).join('<REDACTED>')) : value);

function record(dir: URL, e: Exchange, key: string) {
  mkdirSync(dir, { recursive: true });
  const { ms, ...rest } = e;
  writeFileSync(new URL(`${e.name}.json`, dir), JSON.stringify({ synthetic: false, recordedAt: new Date().toISOString(), ms, ...(scrub(rest, key) as object) }, null, 2) + '\n');
}

// ---------------------------------------------------------------- report

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function caseRow(provider: ProviderId, c: CaseResult): string {
  const name = PROVIDER_NAMES[provider];
  if ('error' in c.outcome) {
    return `| ${name} | ${c.caseId} | ✗ ${c.outcome.error.code} | – | – | – | – | – | ${cell(c.outcome.error.message.slice(0, 120))} |`;
  }
  const o = c.outcome;
  const [first, second] = o.attempts;
  const mark = (a: typeof first | undefined) => (!a ? '–' : a.ok ? '✓' : '✗');
  const notes: string[] = [];
  if (o.attempts.some((a) => a.fellBack)) notes.push('json_schema refused → json_object');
  if (o.ok) notes.push(...o.evaluation.notes.map((n) => `fixed: ${n}`));
  if (!c.pass) {
    // show what the model actually sent, so a failure can be diagnosed from the report alone
    o.attempts.forEach((a, i) => {
      notes.push(`${i === 0 ? 'answer' : 'repair'}: ${describeAnswer(a.text)}`);
      if (a.problems.length) notes.push(`problems: ${a.problems.map((p) => p.message).join(' / ')}`);
    });
    if (c.missing.length) notes.push(`missing: ${c.missing.join(', ')}`);
  }
  const changes = o.ok ? String(o.evaluation.changes.length) : '–';
  return `| ${name} | ${c.caseId} | ${c.pass ? '✓' : '✗'} | ${mark(first)} | ${mark(second)} | ${first.outputMode} | ${o.usage.latencyMs} ms | ${o.usage.inputTokens} / ${o.usage.outputTokens} | ${changes} | ${cell(notes.join('; '))} |`;
}

export function renderReport(opts: SpikeOptions, results: ProviderResult[], skipped: { id: ProviderId; reason: string }[]): string {
  const n = opts.cases.length;
  const out: string[] = [];
  out.push(`# AI provider ${opts.evaluation ? 'evaluation' : 'smoke test'}: ${opts.mode === 'mock' ? 'MOCK RUN' : 'REAL RUN'}`, '');
  out.push(
    opts.mode === 'mock'
      ? '> **Synthetic responses** from `fixtures/ai/providers/` served by a local mock. This checks the pipeline and the error mapping. It says **nothing** about real provider behaviour.'
      : '> Real provider APIs, using the keys in `.env`. Keys are never written to the report or the recordings.',
    '',
  );
  out.push(`Date: ${new Date().toISOString()} · Node ${process.version} · ${n} cases · bar: ${Math.min(PASS_BAR, n)} of ${n} cases pass (after the repair round, as users see it)`, '');

  out.push('## Providers', '', '| Provider | Model | Output mode | Key check | Models listed | Usable | Model in list | Passed | First try | Meets bar |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const listedCount = 'error' in r.models ? `✗ ${r.models.error.code}` : String(r.models.total);
    const usable = 'error' in r.models ? '–' : String(r.models.usable.length);
    out.push(
      `| ${PROVIDER_NAMES[r.id]} | \`${r.model}\` | ${r.outputMode} | ${r.keyCheck.ok ? '✓' : `✗ ${r.keyCheck.error.code}`} | ${listedCount} | ${usable} | ${r.modelListed === null ? '–' : r.modelListed ? '✓' : '✗'} | ${r.passed}/${r.cases.length} | ${r.passedFirstTry}/${r.cases.length} | ${r.meetsBar ? '✓' : '✗'} |`,
    );
  }
  for (const s of skipped) out.push(`| ${PROVIDER_NAMES[s.id]} | – | – | skipped: ${s.reason} | | | | | | |`);
  if (opts.evaluation) out.push('', ...renderEvaluation(results));

  out.push('', '## Cases', '', 'Result = usable and does what was asked. 1st / Repair = whether each answer passed the template checks.', '');
  out.push('| Provider | Case | Result | 1st | Repair | Output mode | Latency | Tokens in / out | Changes | Notes |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) for (const c of r.cases) out.push(caseRow(r.id, c));

  if (opts.probes !== false) out.push('', '## Error probes', '', '| Provider | Probe | Expected | Got | Retry after |', '|---|---|---|---|---|');
  for (const r of results) {
    for (const p of r.probes) {
      out.push(`| ${PROVIDER_NAMES[r.id]} | ${p.name} | ${p.expected} | ${p.got === p.expected ? '✓' : '✗'} ${p.got} | ${p.retryAfterS === undefined ? '–' : (p.retryAfterS ?? 'none')} |`);
    }
  }
  if (opts.mode === 'real' && opts.probes !== false) out.push('', 'Rate limits (429) are not probed against real providers. Their handling is covered by the mock run and the server tests.');

  out.push('', '## Usable models', '');
  for (const r of results) {
    if ('error' in r.models) continue;
    const list = r.models.usable.slice(0, 40).map((m) => `\`${m.id}\` (${m.outputMode}${m.contextWindow ? `, ${Math.round(m.contextWindow / 1000)}k` : ''})`);
    out.push(`- **${PROVIDER_NAMES[r.id]}** (${r.models.usable.length}): ${list.join(', ')}${r.models.usable.length > 40 ? ', …' : ''}`);
  }

  if (opts.showAnswers) {
    out.push('', '## Raw answers', '');
    for (const r of results)
      for (const c of r.cases) {
        if ('error' in c.outcome) continue;
        c.outcome.attempts.forEach((a, i) => out.push(`### ${PROVIDER_NAMES[r.id]} · ${c.caseId} · ${i === 0 ? 'answer' : 'repair'}`, '', '```json', a.text, '```', ''));
      }
  }
  return out.join('\n') + '\n';
}
