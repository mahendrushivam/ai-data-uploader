/**
 * npm run ai:smoke [-- options]
 *
 *   --mock                  use the local mock providers (synthetic fixtures, no keys, no network)
 *   --record                real run only: save every response (keys removed) to fixtures/ai/providers/<provider>/recorded/
 *                           and the report to fixtures/ai/providers/SPIKE_REPORT.md
 *   --only gemini,groq      run only these providers
 *   --model groq=openai/gpt-oss-120b   try another model (repeatable)
 *   --cases add_column,...  run only these cases (fixtures/ai/spike-cases.json)
 *   --show-answers          add every raw model answer to the report (for diagnosing a failed case)
 *   --eval                  the M7 evaluation (npm run ai:eval): 25 cases (fixtures/ai/eval-cases.json) on EVERY curated
 *                           model of each provider (or the --model ones; repeat --model for several), no probes, and
 *                           the Recommended bar (>= 90% pass). Report: fixtures/ai/providers/EVAL_REPORT.md with --record.
 *
 * Real run: keys come from GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY (environment or .env). Providers
 * without a key are skipped. Exit code 0 = every tested provider meets the M0 bar and every probe matched.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { FIXTURES, loadCases } from './cases';
import { MOCK_KEYS, startMockProviders } from './mockProviders';
import { CATALOG } from '../../server/src/ai/catalog.js';
import { KEY_ENV, PROVIDERS, REAL_BASE_URLS, type ProviderId } from './providers';
import { runSpike, type SpikeOptions } from './spike';

const { values } = parseArgs({
  options: {
    mock: { type: 'boolean', default: false },
    record: { type: 'boolean', default: false },
    only: { type: 'string' },
    model: { type: 'string', multiple: true, default: [] },
    cases: { type: 'string' },
    'show-answers': { type: 'boolean', default: false },
    eval: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

async function main(): Promise<number> {
  if (values.help) {
    console.log('Usage: npm run ai:smoke -- [--mock] [--record] [--only gemini,groq,openrouter] [--model provider=model] [--cases id,...] [--show-answers]');
    return 0;
  }
  const envFile = new URL('../../.env', import.meta.url);
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const only = values.only ? (values.only.split(',').map((s) => s.trim()) as ProviderId[]) : [...PROVIDERS];
  const badProvider = only.find((p) => !PROVIDERS.includes(p));
  if (badProvider) throw new Error(`Unknown provider "${badProvider}". Use: ${PROVIDERS.join(', ')}`);
  const models: Partial<Record<ProviderId, string[]>> = {};
  for (const m of values.model) {
    const [p, ...rest] = m.split('=');
    if (!PROVIDERS.includes(p as ProviderId) || !rest.length) throw new Error(`--model must look like groq=openai/gpt-oss-120b (got "${m}")`);
    (models[p as ProviderId] ??= []).push(rest.join('='));
  }
  // The evaluation covers every curated model (recommended, best quality, lowest cost); the smoke test the recommended one.
  const modelsFor = (id: ProviderId): (string | undefined)[] => models[id] ?? (values.eval ? CATALOG[id].map((e) => e.id) : [undefined]);
  if (values.record && values.mock) throw new Error('--record is for real runs only (it would overwrite fixtures with mock data).');

  const cases = loadCases(values.cases?.split(',').map((s) => s.trim()), values.eval ? 'eval-cases.json' : 'spike-cases.json');
  const mock = values.mock ? await startMockProviders(cases) : null;
  try {
    const providers: SpikeOptions['providers'] = [];
    const skipped: NonNullable<SpikeOptions['skipped']> = [];
    for (const id of only) {
      const key = mock ? MOCK_KEYS[id] : process.env[KEY_ENV[id]]?.trim();
      if (!key) skipped.push({ id, reason: `no ${KEY_ENV[id]}` });
      else for (const model of modelsFor(id)) providers.push({ id, key, baseUrl: mock ? mock.baseUrls[id] : REAL_BASE_URLS[id], model });
    }
    if (!providers.length) {
      console.error(`No provider to test. Set ${only.map((p) => KEY_ENV[p]).join(' / ')} in .env, or use --mock.`);
      return 2;
    }

    console.error(`Running ${cases.length} case(s) on ${providers.map((p) => p.id).join(', ')} (${mock ? 'mock' : 'real'})…`);
    const report = await runSpike({
      mode: mock ? 'mock' : 'real',
      providers,
      skipped,
      cases,
      showAnswers: values['show-answers'],
      evaluation: values.eval,
      probes: !values.eval,
      // Evaluation runs aren't recorded per call (several models per provider would overwrite each other).
      recordTo: values.record && !values.eval ? (p) => new URL(`providers/${p}/recorded/`, FIXTURES) : undefined,
    });

    console.log(report.markdown);
    if (values.record) {
      const file = new URL(`providers/${values.eval ? 'EVAL_REPORT' : 'SPIKE_REPORT'}.md`, FIXTURES);
      writeFileSync(file, report.markdown);
      console.error(`Report saved to ${file.pathname}. Responses saved under fixtures/ai/providers/<provider>/recorded/.`);
    }
    console.error(
      values.eval
        ? report.ok
          ? '✓ Every Recommended model passes at least 90% of the evaluation.'
          : '✗ A Recommended model is below 90% (see the Evaluation table): change its tag in server/src/ai/catalog.ts.'
        : report.ok
          ? '✓ All tested providers meet the M0 bar.'
          : '✗ At least one provider is below the M0 bar or a probe did not match (see the report).',
    );
    return report.ok ? 0 : 1;
  } finally {
    await mock?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`ai:smoke failed: ${(err as Error).message}`);
    process.exit(2);
  },
);
