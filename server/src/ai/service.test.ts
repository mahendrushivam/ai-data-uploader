import { describe, expect, it } from 'vitest';
import { WIRE_JSON_SCHEMA } from '@datadesk/shared/aiWire';
import type { AiProviderId } from '@datadesk/shared/api';
import { createAiService, type AiServiceDeps } from './service.js';
import { fixture, toResponse, type Call, type FixtureResponse } from './testFetch.js';
import { GEMINI_BASE_URL } from './providers/gemini.js';
import { GROQ_BASE_URL, OPENROUTER_BASE_URL } from './providers/openaiCompatible.js';

const KEYS = { GEMINI_API_KEY: 'gem-secret-111', GROQ_API_KEY: 'groq-secret-222', OPENROUTER_API_KEY: 'or-secret-333' };
const BASES: [AiProviderId, string][] = [['gemini', GEMINI_BASE_URL], ['groq', GROQ_BASE_URL], ['openrouter', OPENROUTER_BASE_URL]];

/** Routes each request by provider and path: GET → "models" (or "key"), POST → the chat fixture. Overridable. */
function routerFetch(over: Partial<Record<AiProviderId, { get?: string | FixtureResponse; post?: string | FixtureResponse }>> = {}) {
  const calls: (Call & { provider: AiProviderId })[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const [provider] = BASES.find(([, b]) => url.startsWith(b))!;
    const method = init?.method ?? 'GET';
    calls.push({ provider, url, method, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const o = over[provider] ?? {};
    const pick = method === 'GET' ? (o.get ?? (url.endsWith('/key') ? 'key' : 'models')) : (o.post ?? (provider === 'gemini' ? 'generate-success' : 'chat-success'));
    return toResponse(typeof pick === 'string' ? fixture(provider, pick) : pick);
  };
  return { fetch: fetchImpl, calls, count: (p: AiProviderId, method = 'GET') => calls.filter((c) => c.provider === p && c.method === method).length };
}

function service(config: Partial<AiServiceDeps['config']> = {}, fetchOver: Parameters<typeof routerFetch>[0] = {}) {
  const logs: { obj: object; msg: string }[] = [];
  let clock = 1_000_000;
  const f = routerFetch(fetchOver);
  const ai = createAiService({
    config: { AI_REQUEST_TIMEOUT_MS: 2000, AI_MAX_OUTPUT_TOKENS: 4096, AI_MODELS_CACHE_SECONDS: 600, AI_FAKE: false, ...config },
    log: { warn: (obj, msg) => logs.push({ obj, msg }) },
    fetch: f.fetch,
    now: () => clock,
    retryDelayMs: 0,
  });
  return { ai, f, logs, tick: (ms: number) => (clock += ms) };
}

const assist = { system: () => 'S', user: 'U', schema: WIRE_JSON_SCHEMA };

describe('statuses', () => {
  it('a provider is connected when its env key is set (workspace key); otherwise not connected', () => {
    expect(service({ GROQ_API_KEY: 'k' }).ai.statuses()).toEqual([
      { id: 'gemini', name: 'Gemini', state: 'not_connected' },
      { id: 'groq', name: 'Groq', state: 'workspace_key' },
      { id: 'openrouter', name: 'OpenRouter', state: 'not_connected' },
    ]);
  });
});

describe('models', () => {
  it('returns one curated group per provider; unconnected providers are listed empty and never called', async () => {
    const { ai, f } = service({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY, OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY });
    const [gemini, groq, openrouter] = await ai.models();
    expect(gemini).toMatchObject({
      id: 'gemini',
      state: 'workspace_key',
      recommended: 'gemini-3.5-flash',
      hidden: { noStructuredOutput: 1, notAllowed: 0 },
      error: null,
      updatedAt: new Date(1_000_000).toISOString(),
    });
    expect(gemini.models.map((m) => [m.id, m.tags])).toEqual([
      ['gemini-3.5-flash', ['recommended']],
      ['gemini-3.6-flash', ['best_quality']],
      ['gemini-3.5-flash-lite', ['lowest_cost']],
      ['gemini-2.5-flash', []],
    ]);
    expect(groq).toEqual({ id: 'groq', name: 'Groq', state: 'not_connected', models: [], recommended: null, hidden: { noStructuredOutput: 0, notAllowed: 0 }, error: null, updatedAt: null });
    expect(openrouter.recommended).toBe('anthropic/claude-sonnet-4');
    expect(openrouter.models[0]).toMatchObject({ id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', outputMode: 'tools', tags: ['recommended'] });
    expect(f.count('groq')).toBe(0);
  });

  it('caches lists for AI_MODELS_CACHE_SECONDS; "refresh" re-fetches only lists older than 30 s', async () => {
    const { ai, f, tick } = service({ GROQ_API_KEY: 'k' });
    await ai.models();
    await ai.models();
    await ai.models({}, { refresh: true }); // fetched just now: refresh is ignored
    expect(f.count('groq')).toBe(1);
    tick(31_000);
    await ai.models({}, { refresh: true });
    expect(f.count('groq')).toBe(2);
    tick(599_000);
    await ai.models();
    expect(f.count('groq')).toBe(2);
    tick(2_000);
    await ai.models();
    expect(f.count('groq')).toBe(3);
  });

  it('concurrent requests share one fetch', async () => {
    const { ai, f } = service({ GROQ_API_KEY: 'k' });
    await Promise.all([ai.models(), ai.models(), ai.models()]);
    expect(f.count('groq')).toBe(1);
  });

  it('a rejected key shows a plain message, marks the provider "needs attention", and is retried after 30 s', async () => {
    const { ai, f, tick, logs } = service({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY }, { gemini: { get: 'error-invalid-key' } });
    const [gemini] = await ai.models();
    expect(gemini).toMatchObject({
      state: 'needs_attention',
      models: [],
      error: { code: 'auth', message: 'Gemini rejected the API key. It may have been revoked or mistyped.', retryAfterS: null },
    });
    expect(ai.statuses()[0].state).toBe('needs_attention');
    expect(logs[0]).toMatchObject({ msg: 'AI provider error', obj: { provider: 'gemini', during: 'models', code: 'auth', status: 400 } });
    await ai.models();
    expect(f.count('gemini')).toBe(1);
    tick(30_001);
    await ai.models();
    expect(f.count('gemini')).toBe(2);
  });

  it('a rate-limited list passes the wait time on', async () => {
    const { ai } = service({ GROQ_API_KEY: 'k' }, { groq: { get: 'error-rate-limit' } });
    expect((await ai.models())[1].error).toEqual({ code: 'rate_limit', message: 'Groq is limiting requests on this key. Try again in 18 s.', retryAfterS: 18 });
  });

  it('applies AI_ALLOWED_MODELS and warns when a curated model is missing from the live list', async () => {
    const { ai, logs } = service(
      { GEMINI_API_KEY: 'k', AI_ALLOWED_MODELS: 'gemini:gemini-3.5-flash*' },
      { gemini: { get: { status: 200, headers: {}, body: { models: [{ name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }] } } } },
    );
    const [gemini] = await ai.models();
    expect(gemini.models.map((m) => m.id)).toEqual(['gemini-3.5-flash']);
    expect(gemini.hidden).toEqual({ noStructuredOutput: 0, notAllowed: 1 });
    expect(logs).toContainEqual({ obj: { provider: 'gemini', missing: ['gemini-3.6-flash', 'gemini-3.5-flash-lite'] }, msg: expect.stringContaining('catalog.ts') });
  });
});

describe('generate', () => {
  it('refuses providers that are not connected and models outside the allowlist, without calling anyone', async () => {
    const { ai, f } = service({ GEMINI_API_KEY: 'k', AI_ALLOWED_MODELS: 'gemini:gemini-3.5-*' });
    await expect(ai.generate('groq', 'llama-3.3-70b-versatile', assist)).rejects.toMatchObject({ code: 'not_connected' });
    await expect(ai.generate('gemini', 'gemini-2.5-flash', assist)).rejects.toMatchObject({ code: 'model_not_allowed' });
    expect(f.calls).toHaveLength(0);
  });

  it('Gemini 3.5 Flash: schema mode, no temperature (provider default), the configured output limit', async () => {
    const { ai, f } = service({ GEMINI_API_KEY: KEYS.GEMINI_API_KEY });
    const r = await ai.generate('gemini', 'gemini-3.5-flash', assist);
    const post = f.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`${GEMINI_BASE_URL}/models/gemini-3.5-flash:generateContent`);
    expect(post.body.generationConfig).toMatchObject({ maxOutputTokens: 4096, responseMimeType: 'application/json' });
    expect(post.body.generationConfig).not.toHaveProperty('temperature');
    expect(r.outputMode).toBe('json_schema');
  });

  it('Claude Sonnet 4 on OpenRouter is called in tools mode (from the model list)', async () => {
    const { ai, f } = service({ OPENROUTER_API_KEY: 'k' }, { openrouter: { post: 'chat-tools-success' } });
    const r = await ai.generate('openrouter', 'anthropic/claude-sonnet-4', assist);
    expect(r.outputMode).toBe('tools');
    expect(f.calls.find((c) => c.method === 'POST')!.body).toMatchObject({ tool_choice: { function: { name: 'propose_template_changes' } }, temperature: 0.2 });
  });

  it('refuses a model the provider does not list, or lists without structured output', async () => {
    const { ai } = service({ OPENROUTER_API_KEY: 'k' });
    await expect(ai.generate('openrouter', 'anthropic/claude-opus-99', assist)).rejects.toMatchObject({ code: 'model_not_found' });
    await expect(ai.generate('openrouter', 'example/legacy-chat', assist)).rejects.toMatchObject({ code: 'unsupported_format' });
  });

  it('Groq falls back to json_object when json_schema is refused', async () => {
    let refused = false;
    const f = routerFetch();
    const refuseOnce: typeof fetch = async (input, init) => {
      if (init?.method === 'POST' && !refused) {
        refused = true;
        return toResponse(fixture('groq', 'error-json-schema-unsupported'));
      }
      return f.fetch(input, init);
    };
    const ai = createAiService({
      config: { GROQ_API_KEY: 'k', AI_REQUEST_TIMEOUT_MS: 2000, AI_MAX_OUTPUT_TOKENS: 4096, AI_MODELS_CACHE_SECONDS: 600, AI_FAKE: false },
      log: { warn: () => {} },
      fetch: refuseOnce,
    });
    expect(await ai.generate('groq', 'llama-3.3-70b-versatile', assist)).toMatchObject({ outputMode: 'json_object', fellBack: true });
    expect(f.calls.filter((c) => c.method === 'POST').map((c) => c.body.response_format.type)).toEqual(['json_object']);
  });

  it('provider errors are logged with the key removed, and rethrown', async () => {
    const echo: FixtureResponse = { status: 400, headers: {}, body: { error: { message: `Bad request for key ${KEYS.GROQ_API_KEY}` } } };
    const { ai, logs } = service({ GROQ_API_KEY: KEYS.GROQ_API_KEY }, { groq: { post: echo } });
    await expect(ai.generate('groq', 'llama-3.3-70b-versatile', assist)).rejects.toMatchObject({ code: 'bad_request' });
    expect(logs.at(-1)).toMatchObject({ obj: { provider: 'groq', during: 'generate', code: 'bad_request', detail: 'Bad request for key <REDACTED>' } });
    expect(JSON.stringify(logs)).not.toContain(KEYS.GROQ_API_KEY);
  });
});

describe('AI_FAKE', () => {
  it('connects every provider with fake keys, never uses real ones, and answers in-process', async () => {
    const calls: string[] = [];
    const ai = createAiService({
      config: { ...KEYS, AI_FAKE: true, AI_REQUEST_TIMEOUT_MS: 2000, AI_MAX_OUTPUT_TOKENS: 4096, AI_MODELS_CACHE_SECONDS: 600 },
      log: { warn: () => {} },
      fetch: async (u) => (calls.push(String(u)), new Response('{}')), // must not be used
    });
    expect(ai.statuses().map((s) => s.state)).toEqual(['workspace_key', 'workspace_key', 'workspace_key']);
    const groups = await ai.models();
    expect(groups.map((g) => g.recommended)).toEqual(['gemini-3.5-flash', 'llama-3.3-70b-versatile', 'anthropic/claude-sonnet-4']);
    expect(groups[2].hidden.noStructuredOutput).toBe(1);
    for (const [p, model] of [['gemini', 'gemini-3.5-flash'], ['groq', 'llama-3.3-70b-versatile'], ['openrouter', 'anthropic/claude-sonnet-4']] as const) {
      const r = await ai.generate(p, model, assist);
      expect(JSON.parse(r.text)).toMatchObject({ changes: [] });
    }
    await expect(ai.generate('groq', 'fake-rate-limit', assist)).rejects.toMatchObject({ code: 'model_not_found' }); // not in the list
    expect(calls).toEqual([]);
  });
});

describe('per-user keys (M6): the user’s own key ▸ the workspace key ▸ not connected', () => {
  const userKey = (key: string | null, status: 'ok' | 'needs_attention' = 'ok') => ({ key, fingerprint: Buffer.alloc(32, 7), status });

  it('a user key takes priority, and is what the provider receives', async () => {
    const { ai, f } = service({ GROQ_API_KEY: 'workspace-groq' });
    const keys = { groq: userKey('user-groq') };
    expect(ai.resolve('groq', keys)).toEqual({ key: 'user-groq', source: 'user', fingerprint: Buffer.alloc(32, 7) });
    expect(ai.resolve('groq')).toEqual({ key: 'workspace-groq', source: 'workspace', fingerprint: null });
    expect(ai.resolve('gemini', keys)).toBeNull();
    await ai.generate('groq', 'llama-3.3-70b-versatile', assist, keys);
    expect(f.calls.every((c) => c.headers.authorization === 'Bearer user-groq')).toBe(true);
    expect(ai.statuses(keys).map((s) => s.state)).toEqual(['not_connected', 'user_key', 'not_connected']);
    expect(ai.hasWorkspaceKey('groq')).toBe(true);
    expect(ai.hasWorkspaceKey('gemini')).toBe(false);
  });

  it('a flagged user key shows "needs attention"; one that can no longer be read falls back to the workspace key', () => {
    const { ai } = service({ GROQ_API_KEY: 'workspace-groq' });
    expect(ai.statuses({ groq: userKey('k', 'needs_attention') })[1].state).toBe('needs_attention');
    expect(ai.resolve('groq', { groq: userKey(null) })?.source).toBe('workspace');
    expect(ai.statuses({ gemini: userKey(null) })[0].state).toBe('needs_attention'); // nothing to fall back to
  });

  it('model lists are cached per key, so users with different keys never share (or thrash) a list', async () => {
    const { ai, f } = service({ GROQ_API_KEY: 'workspace-groq' });
    await ai.models({ groq: userKey('alice-key') });
    await ai.models({ groq: userKey('bob-key') });
    await ai.models({ groq: userKey('alice-key') });
    await ai.models();
    expect(f.calls.filter((c) => c.method === 'GET').map((c) => c.headers.authorization)).toEqual(['Bearer alice-key', 'Bearer bob-key', 'Bearer workspace-groq']);
  });

  it('testKey checks a key and refreshes its cached list; a rejection is logged without the key', async () => {
    const { ai, f, logs } = service({}, { groq: { get: 'error-invalid-key' } });
    await expect(ai.testKey('groq', 'typo-key-12345')).rejects.toMatchObject({ code: 'auth' });
    expect(JSON.stringify(logs)).not.toContain('typo-key-12345');
    expect(logs.at(-1)).toMatchObject({ obj: { during: 'key-check', code: 'auth' } });
    const ok = service({ GROQ_API_KEY: 'k' });
    await ok.ai.models();
    await ok.ai.testKey('groq', 'k');
    await ok.ai.models();
    expect(ok.f.count('groq')).toBe(3); // list, key check, list again (the cache was cleared)
    expect(f.calls).toHaveLength(1);
  });

  it('in AI_FAKE mode a saved user key is used too (so Settings can be tried without real keys)', async () => {
    const ai = createAiService({ config: { AI_FAKE: true, AI_REQUEST_TIMEOUT_MS: 2000, AI_MAX_OUTPUT_TOKENS: 4096, AI_MODELS_CACHE_SECONDS: 600 }, log: { warn: () => {} } });
    await expect(ai.testKey('gemini', 'fake-invalid')).rejects.toMatchObject({ code: 'auth' });
    await ai.testKey('gemini', 'my-own-key');
    expect(ai.statuses({ gemini: userKey('my-own-key') })[0].state).toBe('user_key');
  });
});
