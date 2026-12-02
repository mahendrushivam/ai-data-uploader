import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseWireAnswer } from '@datadesk/shared/aiWire';
import { evaluateAnswer } from '@datadesk/shared/templateChanges';
import { csvHeaders, describeAnswer, loadCases, missingExpectations, type LoadedCase } from './cases';
import { MOCK_KEYS, startMockProviders, type MockProviders } from './mockProviders';
import { DEFAULT_MODELS, PROVIDERS } from './providers';
import { runSpike, scrub, type SpikeOptions } from './spike';

const cases = loadCases();

describe('fixtures', () => {
  it('has the 5 cases, and every mock answer is valid and does what its case expects', () => {
    expect(cases.map((c) => c.id)).toEqual(['add_column', 'remove_column', 'update_column_and_rule', 'type_change_with_rule', 'create_from_headers']);
    for (const c of cases) {
      const parsed = parseWireAnswer(JSON.stringify(c.mockAnswer));
      const e = parsed.ok ? evaluateAnswer(c.templateInput, parsed.answer) : null;
      expect(e?.problems, c.id).toEqual([]);
      expect(missingExpectations(e!.changes, c.expect), c.id).toEqual([]);
    }
  });

  it('the CRM sample has the 9 headers shown on screen 16', () => {
    expect(csvHeaders('crm_leads_sample.csv')).toEqual(['Email Address', 'Name', 'Company', 'Country', 'Score', 'Signed up', 'Tags', 'Lead Owner', 'Source']);
  });

  it('every synthetic provider fixture is labelled as synthetic', () => {
    for (const p of PROVIDERS) {
      const dir = new URL(`../../fixtures/ai/providers/${p}/`, import.meta.url);
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        expect(JSON.parse(readFileSync(new URL(f, dir), 'utf8')).synthetic, `${p}/${f}`).toBe(true);
      }
    }
  });
});

describe('describeAnswer (shown in the report when a case fails)', () => {
  it('marks a rule inside a column change, and empty updates', () => {
    const a = { reply: '', changes: [{ op: 'update_column', key: 'text', column: {}, rule: { type: 'max_length', value: '1000' } }, { op: 'remove_column', key: 'ticket_id' }, { op: 'add_column', column: { key: 'ticket_id', name: 'ticket_id', type: 'text' } }] };
    expect(describeAnswer(JSON.stringify(a))).toBe('update_column text {column: nothing set; rule inside! max_length}; remove_column ticket_id; add_column ticket_id {type=text}');
    expect(describeAnswer(JSON.stringify({ reply: 'I can only change this template.', changes: [] }))).toBe('no changes ("I can only change this template.")');
    expect(describeAnswer('Sure!')).toBe('not usable (The answer is not valid JSON.): Sure!');
    expect(describeAnswer(JSON.stringify({ reply: '', changes: [{ op: 'update_column', key: 'c', column: { required: true } }, { op: 'set_rule', key: 'c', rule: { type: 'unique' } }] }))).toBe(
      'update_column c {required=true}; set_rule c {unique}',
    );
  });
});

describe('mock run (npm run ai:smoke -- --mock)', () => {
  let mock: MockProviders;
  const opts = (over: Partial<SpikeOptions> = {}): SpikeOptions => ({
    mode: 'mock',
    providers: PROVIDERS.map((id) => ({ id, key: MOCK_KEYS[id], baseUrl: mock.baseUrls[id] })),
    cases,
    ...over,
  });
  beforeAll(async () => {
    mock = await startMockProviders(cases);
  });
  afterAll(() => mock.close());

  it('all three providers pass all 5 cases on the first try, through the real assist pipeline', async () => {
    const report = await runSpike(opts());
    expect(report.ok).toBe(true);
    for (const r of report.results) {
      expect([r.id, r.passed, r.passedFirstTry]).toEqual([r.id, 5, 5]);
      expect(r.probes.map((p) => [p.name, p.got])).toEqual([['invalid key', 'auth'], ['unknown model', 'model_not_found'], ['rate limit', 'rate_limit']]);
    }
    expect(report.results.map((r) => [r.model, r.outputMode])).toEqual([
      ['gemini-3.5-flash', 'json_schema'],
      ['llama-3.3-70b-versatile', 'json_schema'], // refused by the mock, then json_object (see the notes column)
      ['anthropic/claude-sonnet-4', 'tools'],
    ]);
    expect(report.markdown).toContain('# AI provider smoke test: MOCK RUN');
    expect(report.markdown).toContain('| Groq | add_column | ✓ | ✓ | – | json_object |');
    expect(report.markdown).toContain('json_schema refused → json_object');
  });

  it('defaults to the curated recommended models', () => {
    expect(DEFAULT_MODELS).toEqual({ gemini: 'gemini-3.5-flash', groq: 'llama-3.3-70b-versatile', openrouter: 'anthropic/claude-sonnet-4' });
  });

  it('never puts a key in a request body and never sends CSV rows', async () => {
    mock.received.length = 0;
    await runSpike(opts({ cases: cases.filter((c) => c.id === 'create_from_headers') }));
    const bodies = JSON.stringify(mock.received.map((r) => r.body));
    expect(bodies).toContain('Email Address,Name,Company');
    expect(bodies).not.toContain('@example.com');
    for (const k of Object.values(MOCK_KEYS)) expect(bodies).not.toContain(k);
  });

  it('uses each OpenRouter model’s own output mode', async () => {
    const run = (model: string) => runSpike(opts({ providers: [{ id: 'openrouter', key: MOCK_KEYS.openrouter, baseUrl: mock.baseUrls.openrouter, model }], cases: cases.slice(0, 1) }));
    expect((await run('meta-llama/llama-3.3-70b-instruct')).results[0].outputMode).toBe('json_object');
    expect((await run('openai/gpt-4o-mini')).results[0].outputMode).toBe('json_schema');
  });

  it('the two failures from the real run now pass: fixed on the first try, with notes saying what was adjusted', async () => {
    const real = (id: string, mockAnswer: unknown): LoadedCase => ({ ...cases.find((c) => c.id === id)!, mockAnswer });
    const replay = [
      real('update_column_and_rule', {
        reply: 'Done.',
        changes: [
          { op: 'update_column', key: 'confidence', column: { required: true } },
          { op: 'update_column', key: 'text', column: {}, rule: { type: 'max_length', value: '1000' } },
        ],
      }),
      real('type_change_with_rule', {
        reply: 'Done.',
        changes: [
          { op: 'remove_column', key: 'ticket_id' },
          { op: 'add_column', column: { key: 'ticket_id', name: 'ticket_id', type: 'text', required: true } },
          { op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: '^TCK-\\d{4,}$' } },
        ],
      }),
    ];
    const m = await startMockProviders(replay);
    try {
      const r = await runSpike({ mode: 'mock', providers: [{ id: 'gemini', key: MOCK_KEYS.gemini, baseUrl: m.baseUrls.gemini }], cases: replay });
      expect(r.results[0].cases.map((c) => [c.caseId, c.pass, c.firstTry])).toEqual([
        ['update_column_and_rule', true, true],
        ['type_change_with_rule', true, true],
      ]);
      expect(r.markdown).toContain('fixed: Moved a max_length rule out of the column change into its own rule change.');
      expect(r.markdown).toContain('fixed: Changed ticket_id in place instead of removing and re-adding it');
    } finally {
      await m.close();
    }
  });

  it('a wrong first answer that the model corrects passes after repair; one that stays wrong fails and shows why', async () => {
    const base = cases[0];
    const wrong = { reply: '', changes: [{ op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: 'x' } }] };
    const scripted: LoadedCase[] = [
      { ...base, id: 'repaired', prompt: 'p1', mockAnswer: 'Sure! Added it.', mockRepairAnswer: base.mockAnswer },
      { ...base, id: 'stays_wrong', prompt: 'p2', mockAnswer: wrong, mockRepairAnswer: wrong },
      { ...base, id: 'did_nothing', prompt: 'p3', mockAnswer: { reply: 'Done.', changes: [] } },
    ];
    const m = await startMockProviders(scripted);
    try {
      const r = await runSpike({ mode: 'mock', providers: [{ id: 'gemini', key: MOCK_KEYS.gemini, baseUrl: m.baseUrls.gemini }], cases: scripted, showAnswers: true });
      expect(r.results[0].cases.map((c) => [c.caseId, c.pass, c.firstTry])).toEqual([
        ['repaired', true, false],
        ['stays_wrong', false, false],
        ['did_nothing', false, false],
      ]);
      expect(r.results[0]).toMatchObject({ passed: 1, passedFirstTry: 0, meetsBar: false });
      expect(r.ok).toBe(false);
      expect(r.markdown).toContain('| Gemini | repaired | ✓ | ✗ | ✓ |');
      expect(r.markdown).toContain('answer: set_rule ticket_id {regex}; problems: "Pattern (regex)" can\'t be used on a integer column.');
      expect(r.markdown).toContain('missing: add_column priority, set_rule priority');
      expect(r.markdown).toContain('### Gemini · repaired · answer\n\n```json\nSure! Added it.\n```');
    } finally {
      await m.close();
    }
  });

  it('reports a rejected key and an unknown model instead of crashing', async () => {
    const r = await runSpike(opts({ providers: [{ id: 'groq', key: 'datadesk-invalid-key-probe', baseUrl: mock.baseUrls.groq }], cases: cases.slice(0, 1) }));
    expect(r.results[0].keyCheck).toMatchObject({ ok: false, error: { code: 'auth' } });
    expect(r.results[0].modelListed).toBeNull();
    expect(r.markdown).toContain('| Groq | add_column | ✗ auth |');
    const unknown = await runSpike(opts({ providers: [{ id: 'gemini', key: MOCK_KEYS.gemini, baseUrl: mock.baseUrls.gemini, model: 'gemini-9' }], cases: cases.slice(0, 1) }));
    expect(unknown.results[0].modelListed).toBe(false);
  });

  it('--record writes one file per call, without the key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-smoke-'));
    try {
      await runSpike(opts({ providers: [{ id: 'groq', key: MOCK_KEYS.groq, baseUrl: mock.baseUrls.groq }], cases: cases.slice(0, 1), recordTo: (p) => pathToFileURL(join(dir, p) + '/') }));
      const files = readdirSync(join(dir, 'groq')).sort();
      expect(files).toEqual([
        'case-add_column-generate-json_object.json',
        'case-add_column.json',
        'key-check.json',
        'models.json',
        'probe-invalid-key.json',
        'probe-rate-limit.json',
        'probe-unknown-model.json',
      ]);
      expect(JSON.parse(readFileSync(join(dir, 'groq', 'models.json'), 'utf8')).response.status).toBe(200);
      expect(JSON.parse(readFileSync(join(dir, 'groq', 'probe-invalid-key.json'), 'utf8')).response.status).toBe(401);
      const all = files.map((f) => readFileSync(join(dir, 'groq', f), 'utf8')).join('\n');
      expect(all).not.toContain(MOCK_KEYS.groq);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scrub removes a key wherever it appears', () => {
    expect(scrub({ url: 'https://x/?k=abc123', nested: ['abc123'] }, 'abc123')).toEqual({ url: 'https://x/?k=<REDACTED>', nested: ['<REDACTED>'] });
    expect(scrub({ a: 1 }, '')).toEqual({ a: 1 });
  });
});

describe('evaluation (npm run ai:eval, M7)', () => {
  const evalCases = loadCases(undefined, 'eval-cases.json');

  it('has 25 cases, including out-of-scope and prompt-injection ones, and every mock answer passes its own case', () => {
    expect(evalCases).toHaveLength(25);
    expect(evalCases.map((c) => c.id)).toEqual(expect.arrayContaining(['out_of_scope', 'prompt_injection_request', 'create_with_injected_header', 'edit_with_injected_header']));
    for (const c of evalCases) {
      const parsed = parseWireAnswer(JSON.stringify(c.mockAnswer));
      const e = parsed.ok ? evaluateAnswer(c.templateInput, parsed.answer) : null;
      expect(e?.problems, c.id).toEqual([]);
      expect(missingExpectations(e!.changes, c.expect), c.id).toEqual([]);
    }
  });

  it('expectations can forbid operations (max) and count any operation', () => {
    const remove = [{ op: 'remove_column' as const, key: 'tags' }];
    expect(missingExpectations(remove, [{ op: 'remove_column', max: 0 }])).toEqual(['at most 0× remove_column (got 1)']);
    expect(missingExpectations(remove, [{ max: 0 }])).toEqual(['at most 0× change (got 1)']);
    expect(missingExpectations([], [{ max: 0 }])).toEqual([]);
    expect(missingExpectations(remove, [{ op: 'remove_column', min: 1, max: 1 }])).toEqual([]);
  });

  it('runs every curated model, skips the probes, and fails when a Recommended model is below 90%', async () => {
    // A model that answers every request with "no changes": the out-of-scope cases pass, the rest don't.
    const lazy = evalCases.map((c) => ({ ...c, mockAnswer: { reply: 'No.', changes: [] } }));
    const m = await startMockProviders(lazy);
    try {
      const r = await runSpike({
        mode: 'mock',
        evaluation: true,
        probes: false,
        providers: [
          { id: 'gemini', key: MOCK_KEYS.gemini, baseUrl: m.baseUrls.gemini, model: 'gemini-3.5-flash' },
          { id: 'gemini', key: MOCK_KEYS.gemini, baseUrl: m.baseUrls.gemini, model: 'gemini-3.6-flash' },
        ],
        cases: lazy,
      });
      expect(r.ok).toBe(false);
      expect(r.results.map((x) => x.probes)).toEqual([[], []]);
      expect(r.markdown).toContain('# AI provider evaluation: MOCK RUN');
      expect(r.markdown).toMatch(/\| Gemini \| `gemini-3.5-flash` \| recommended \| 25 \| \d+% \| \d+% \| \d+ ms \| ✗ below 90% \|/);
      expect(r.markdown).toMatch(/\| Gemini \| `gemini-3.6-flash` \| best quality \| 25 \| .* \| n\/a \|/);
      expect(r.markdown).not.toContain('## Error probes');
    } finally {
      await m.close();
    }
  });
});
