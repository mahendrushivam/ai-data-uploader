import { describe, expect, it } from 'vitest';
import { WIRE_JSON_SCHEMA, parseWireAnswer } from '@datadesk/shared/aiWire';
import type { AiOutputMode, AiProviderId } from '@datadesk/shared/api';
import { classifyError } from './errors.js';
import { createAiHttp } from './http.js';
import { generate, type GenerateRequest, type ProviderAdapter } from './providers/adapter.js';
import { GEMINI_BASE_URL, geminiAdapter, toGeminiSchema } from './providers/gemini.js';
import { GROQ_BASE_URL, OPENROUTER_BASE_URL, TOOL_NAME, groqAdapter, openRouterAdapter } from './providers/openaiCompatible.js';
import { recordings, scriptedFetch, type FixtureResponse } from './testFetch.js';

const KEY = 'test-key-123';
const adapters: Record<AiProviderId, ProviderAdapter> = { gemini: geminiAdapter(), groq: groqAdapter(), openrouter: openRouterAdapter() };

function setup(provider: AiProviderId, script: Parameters<typeof scriptedFetch>[1]) {
  const f = scriptedFetch(provider, script);
  return { ...f, http: createAiHttp({ fetch: f.fetch, timeoutMs: 2000, retryDelayMs: 0 }), adapter: adapters[provider] };
}

const request = (over: Partial<GenerateRequest> = {}): GenerateRequest => ({
  model: 'm',
  system: (mode) => `SYSTEM(${mode})`,
  user: 'USER',
  schema: WIRE_JSON_SCHEMA,
  outputMode: 'json_schema',
  temperature: 0.2,
  maxOutputTokens: 1000,
  ...over,
});

const expectValidAnswer = (text: string) => expect(parseWireAnswer(text)).toMatchObject({ ok: true });

// ---------------------------------------------------------------- Gemini

describe('Gemini adapter', () => {
  it('lists chat models: curated ones included, embeddings/TTS never offered, others without generateContent hidden', async () => {
    const { http, adapter, calls } = setup('gemini', ['models']);
    const { listed, total } = await adapter.listModels(http, KEY);
    expect(calls[0]).toMatchObject({ url: `${GEMINI_BASE_URL}/models?pageSize=1000`, headers: { 'x-goog-api-key': KEY } });
    expect(calls[0].url).not.toContain(KEY); // the key travels in a header, never in the URL
    expect(total).toBe(7);
    expect(listed.map((m) => [m.id, m.outputMode])).toEqual([
      ['gemini-3.5-flash', 'json_schema'],
      ['gemini-3.6-flash', 'json_schema'],
      ['gemini-3.5-flash-lite', 'json_schema'],
      ['gemini-2.5-flash', 'json_schema'],
      ['gemini-legacy-tuning', null],
    ]);
    expect(listed[0]).toMatchObject({ label: 'Gemini 3.5 Flash', contextWindow: 1_048_576 });
  });

  it('follows nextPageToken (at most 5 pages)', async () => {
    const page = (n: number, next?: string): FixtureResponse => ({
      status: 200,
      headers: {},
      body: { models: [{ name: `models/gemini-p${n}`, supportedGenerationMethods: ['generateContent'] }], ...(next ? { nextPageToken: next } : {}) },
    });
    const { http, adapter, calls } = setup('gemini', [page(1, 'a b'), page(2)]);
    expect((await adapter.listModels(http, KEY)).listed.map((m) => m.id)).toEqual(['gemini-p1', 'gemini-p2']);
    expect(calls[1].url).toBe(`${GEMINI_BASE_URL}/models?pageSize=1000&pageToken=a%20b`);
    const endless = setup('gemini', Array.from({ length: 6 }, (_, i) => page(i, 'more')));
    expect((await endless.adapter.listModels(endless.http, KEY)).total).toBe(5);
  });

  it('a bad key is HTTP 400 + API_KEY_INVALID → auth (for listing and for the key check)', async () => {
    const { http, adapter, calls } = setup('gemini', ['error-invalid-key', 'error-invalid-key']);
    await expect(adapter.listModels(http, KEY)).rejects.toMatchObject({ code: 'auth' });
    await expect(adapter.testKey(http, KEY)).rejects.toMatchObject({ code: 'auth' });
    expect(calls[1].url).toBe(`${GEMINI_BASE_URL}/models?pageSize=1`);
  });

  it('generates with responseSchema in Gemini’s dialect; a null temperature is not sent (Gemini 3.x default)', async () => {
    const { http, adapter, calls } = setup('gemini', ['generate-success']);
    const r = await adapter.generateOnce(http, KEY, request({ model: 'gemini-3.5-flash', temperature: null }));
    expect(calls[0].url).toBe(`${GEMINI_BASE_URL}/models/gemini-3.5-flash:generateContent`);
    expect(calls[0].body).toEqual({
      systemInstruction: { parts: [{ text: 'SYSTEM(json_schema)' }] },
      contents: [{ role: 'user', parts: [{ text: 'USER' }] }],
      generationConfig: { maxOutputTokens: 1000, responseMimeType: 'application/json', responseSchema: toGeminiSchema(WIRE_JSON_SCHEMA) },
    });
    expectValidAnswer(r.text);
    expect(r).toMatchObject({ outputMode: 'json_schema', finish: 'STOP', truncated: false, fellBack: false, usage: { input: 1830, output: 96 + 240 } });
  });

  it('sends a temperature when there is one, and json_object mode drops the schema', async () => {
    const { http, adapter, calls } = setup('gemini', ['generate-success']);
    await adapter.generateOnce(http, KEY, request({ outputMode: 'json_object', temperature: 0.2 }));
    expect(calls[0].body.generationConfig).toEqual({ maxOutputTokens: 1000, responseMimeType: 'application/json', temperature: 0.2 });
    expect(calls[0].body.systemInstruction.parts[0].text).toBe('SYSTEM(json_object)');
  });

  const answer = (body: unknown): FixtureResponse => ({ status: 200, headers: {}, body });
  it('skips "thought" parts, flags MAX_TOKENS, and reports blocked or empty answers', async () => {
    const { http, adapter } = setup('gemini', [
      answer({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '{"reply":' }, { text: '"x"}' }] }, finishReason: 'STOP' }] }),
      answer({ candidates: [{ content: { parts: [{ text: '{"reply":"cut' }] }, finishReason: 'MAX_TOKENS' }] }),
      answer({ promptFeedback: { blockReason: 'SAFETY' } }),
      answer({ candidates: [{ finishReason: 'SAFETY' }] }),
      answer({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }),
    ]);
    expect((await adapter.generateOnce(http, KEY, request())).text).toBe('{"reply":"x"}');
    expect(await adapter.generateOnce(http, KEY, request())).toMatchObject({ truncated: true, finish: 'MAX_TOKENS', usage: { input: null, output: null } });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'filtered', message: 'Blocked: SAFETY' });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'filtered' });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'unexpected', message: 'The answer was empty.' });
  });

  it('maps rate limits and unknown models', async () => {
    const { http, adapter } = setup('gemini', ['error-rate-limit', 'error-model-not-found']);
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'rate_limit', retryAfterS: 18 });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'model_not_found' });
  });
});

// ---------------------------------------------------------------- Groq

describe('Groq adapter', () => {
  it('lists active chat models (speech models are never offered); the key check lists models', async () => {
    const { http, adapter, calls } = setup('groq', ['models', 'models']);
    const { listed, total } = await adapter.listModels(http, KEY);
    expect(total).toBe(4);
    expect(listed.map((m) => m.id)).toEqual(['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant']);
    expect(listed[0]).toMatchObject({ contextWindow: 131_072, outputMode: 'json_schema' });
    expect(calls[0]).toMatchObject({ url: `${GROQ_BASE_URL}/models`, headers: { authorization: `Bearer ${KEY}` } });
    await adapter.testKey(http, KEY);
    expect(calls[1].url).toBe(`${GROQ_BASE_URL}/models`);
  });

  it('asks for a strict json_schema; if the model refuses it, retries once in json_object mode', async () => {
    const { http, adapter, calls } = setup('groq', ['error-json-schema-unsupported', 'chat-success']);
    const r = await generate(adapter, http, KEY, request({ model: 'llama-3.3-70b-versatile' }));
    expect(calls[0].body).toMatchObject({
      model: 'llama-3.3-70b-versatile',
      temperature: 0.2,
      max_tokens: 1000,
      messages: [
        { role: 'system', content: 'SYSTEM(json_schema)' },
        { role: 'user', content: 'USER' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'template_changes', strict: true, schema: WIRE_JSON_SCHEMA } },
    });
    expect(calls[1].body).toMatchObject({ response_format: { type: 'json_object' }, messages: [{ content: 'SYSTEM(json_object)' }, {}] });
    expect(r).toMatchObject({ outputMode: 'json_object', fellBack: true, finish: 'stop', usage: { input: 1650, output: 96 } });
    expectValidAnswer(r.text);
  });

  it('does not fall back for other errors, or when already in json_object mode', async () => {
    const a = setup('groq', ['error-rate-limit']);
    await expect(generate(a.adapter, a.http, KEY, request())).rejects.toMatchObject({ code: 'rate_limit', retryAfterS: 18 });
    const b = setup('groq', ['error-json-schema-unsupported']);
    await expect(generate(b.adapter, b.http, KEY, request({ outputMode: 'json_object' }))).rejects.toMatchObject({ code: 'unsupported_format' });
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
  });

  it('maps a bad key and an unknown model', async () => {
    const { http, adapter } = setup('groq', ['error-invalid-key', 'error-model-not-found']);
    await expect(adapter.testKey(http, KEY)).rejects.toMatchObject({ code: 'auth', status: 401 });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'model_not_found' });
  });
});

// ---------------------------------------------------------------- OpenRouter

describe('OpenRouter adapter', () => {
  it('picks each model’s output mode from supported_parameters; models without any are hidden', async () => {
    const { http, adapter } = setup('openrouter', ['models']);
    const { listed } = await adapter.listModels(http, KEY);
    expect(listed.map((m) => [m.id, m.outputMode])).toEqual([
      ['anthropic/claude-sonnet-4', 'tools'],
      ['openai/gpt-4o-mini', 'json_schema'],
      ['google/gemini-2.5-flash', 'json_schema'],
      ['meta-llama/llama-3.3-70b-instruct', 'json_object'],
      ['example/legacy-chat', null],
    ]);
    expect(listed[0]).toMatchObject({ label: 'Anthropic: Claude Sonnet 4', contextWindow: 200_000 });
  });

  it('checks a key with GET /key (free) and sends its attribution headers', async () => {
    const { http, adapter, calls } = setup('openrouter', ['key', 'error-invalid-key']);
    await adapter.testKey(http, KEY);
    expect(calls[0]).toMatchObject({ url: `${OPENROUTER_BASE_URL}/key`, headers: { authorization: `Bearer ${KEY}`, 'x-title': 'DataDesk' } });
    await expect(adapter.testKey(http, KEY)).rejects.toMatchObject({ code: 'auth' });
  });

  it('tools mode (Claude Sonnet 4): forces one function call and reads its arguments', async () => {
    const { http, adapter, calls } = setup('openrouter', ['chat-tools-success']);
    const r = await adapter.generateOnce(http, KEY, request({ model: 'anthropic/claude-sonnet-4', outputMode: 'tools' }));
    expect(calls[0].body).toMatchObject({
      model: 'anthropic/claude-sonnet-4',
      tools: [{ type: 'function', function: { name: TOOL_NAME, parameters: WIRE_JSON_SCHEMA } }],
      tool_choice: { type: 'function', function: { name: TOOL_NAME } },
      messages: [{ content: 'SYSTEM(tools)' }, { content: 'USER' }],
    });
    expect(calls[0].body).not.toHaveProperty('response_format');
    expect(r).toMatchObject({ outputMode: 'tools', finish: 'tool_calls', usage: { input: 2210, output: 120 } });
    expectValidAnswer(r.text);
  });

  const chat = (message: object, finish_reason: string | null = 'stop'): FixtureResponse => ({
    status: 200,
    headers: {},
    body: { choices: [{ message, finish_reason }] },
  });
  it('accepts tool arguments as an object, falls back to content, and flags truncation', async () => {
    const { http, adapter } = setup('openrouter', [
      chat({ tool_calls: [{ function: { name: TOOL_NAME, arguments: { reply: 'x' } } }] }, 'tool_calls'),
      chat({ content: '{"reply":"y"}' }),
      chat({ content: '{"reply":"cu' }, 'length'),
      chat({ content: '' }),
      chat({ content: 'x' }, 'content_filter'),
    ]);
    expect((await adapter.generateOnce(http, KEY, request({ outputMode: 'tools' }))).text).toBe('{"reply":"x"}');
    expect((await adapter.generateOnce(http, KEY, request({ outputMode: 'tools' }))).text).toBe('{"reply":"y"}');
    expect(await adapter.generateOnce(http, KEY, request())).toMatchObject({ truncated: true, finish: 'length' });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'unexpected' });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'filtered' });
  });

  it('treats an error object inside an HTTP 200 as the error it describes', async () => {
    const noCode: FixtureResponse = { status: 200, headers: {}, body: { error: { message: 'odd' } } };
    const { http, adapter } = setup('openrouter', ['error-upstream-in-200', noCode]);
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'unavailable', status: 502 });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'unavailable', status: 502, message: 'odd' });
  });

  it('maps no credits, rate limits (no delay given) and unknown models', async () => {
    const { http, adapter } = setup('openrouter', ['error-no-credits', 'error-rate-limit', 'error-model-not-found']);
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'no_credits' });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'rate_limit', retryAfterS: null });
    await expect(adapter.generateOnce(http, KEY, request())).rejects.toMatchObject({ code: 'model_not_found' });
  });
});

describe('toGeminiSchema', () => {
  it('rewrites the wire schema into Gemini’s OpenAPI subset', () => {
    const g = JSON.stringify(toGeminiSchema(WIRE_JSON_SCHEMA));
    expect(g).not.toContain('additionalProperties');
    expect(g).not.toContain('"null"');
    expect(g).not.toMatch(/"type":\[/);
    type G = { type: string; nullable?: boolean; enum?: unknown[]; propertyOrdering?: string[]; properties: Record<string, G>; items: G };
    const root = toGeminiSchema(WIRE_JSON_SCHEMA) as G;
    expect([root.type, root.propertyOrdering]).toEqual(['OBJECT', ['reply', 'changes', 'warnings']]);
    const change = root.properties.changes.items;
    expect(change.properties.column).toMatchObject({ type: 'OBJECT', nullable: true });
    expect(change.properties.rule_type).toMatchObject({ type: 'STRING', nullable: true });
    expect(change.properties.rule_type.enum).not.toContain(null);
    expect(change.properties.op).not.toHaveProperty('nullable');
  });
});

/**
 * Real responses recorded by `npm run ai:smoke -- --record` (you commit them after the manual run). When present,
 * the adapters must understand them; until then these tests are skipped.
 */
describe.each(['gemini', 'groq', 'openrouter'] as AiProviderId[])('recorded real responses: %s', (provider) => {
  const recs = recordings(provider);
  const one = (name: string) => recs.find((r) => r.name === name);
  it.skipIf(!one('models'))('the recorded model list parses and offers at least one model', async () => {
    const { http, adapter } = setup(provider, [one('models')!.response]);
    expect((await adapter.listModels(http, KEY)).listed.filter((m) => m.outputMode).length).toBeGreaterThan(0);
  });
  it.skipIf(!one('probe-invalid-key'))('a recorded bad-key answer is classified as auth', () => {
    const r = one('probe-invalid-key')!.response;
    expect(classifyError(provider, r.status, r.headers, r.body).code).toBe('auth');
  });
  it.skipIf(!one('probe-unknown-model'))('a recorded unknown-model answer is classified as model_not_found', () => {
    const r = one('probe-unknown-model')!.response;
    expect(classifyError(provider, r.status, r.headers, r.body).code).toBe('model_not_found');
  });
  const answers = recs.filter((r) => r.name.startsWith('case-') && r.response.status === 200);
  it.skipIf(!answers.length)('every recorded successful answer yields text', async () => {
    for (const a of answers) {
      const mode: AiOutputMode = a.name.endsWith('-json_object') ? 'json_object' : provider === 'openrouter' && JSON.stringify(a.response.body).includes('tool_calls') ? 'tools' : 'json_schema';
      const { http, adapter } = setup(provider, [a.response]);
      expect((await adapter.generateOnce(http, KEY, request({ outputMode: mode }))).text.length, a.name).toBeGreaterThan(0);
    }
  });
});
