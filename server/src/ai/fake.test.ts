import { describe, expect, it } from 'vitest';
import { WIRE_JSON_SCHEMA } from '@datadesk/shared/aiWire';
import { buildUserMessage } from '@datadesk/shared/aiPrompt';
import { wireAnswerSchema } from '@datadesk/shared/aiWire';
import { EMPTY_TEMPLATE, evaluateAnswer, type TemplateShape } from '@datadesk/shared/templateChanges';
import { FAKE_INVALID_KEY, createFakeFetch, fakeAssistant } from './fake.js';
import { createAiHttp } from './http.js';
import { generate } from './providers/adapter.js';
import { geminiAdapter } from './providers/gemini.js';
import { groqAdapter, openRouterAdapter } from './providers/openaiCompatible.js';

const http = createAiHttp({ fetch: createFakeFetch((text) => ({ reply: `echo: ${text.slice(-5)}`, changes: [], warnings: [] })), timeoutMs: 1000, retryDelayMs: 0 });
const req = { system: () => 'S', user: 'hello', schema: WIRE_JSON_SCHEMA, outputMode: 'json_schema' as const, temperature: null, maxOutputTokens: 100 };

describe('AI_FAKE providers (used by dev, API tests and e2e from M3)', () => {
  it('answer with the scripted function, in each provider’s own format', async () => {
    for (const [adapter, model, mode] of [[geminiAdapter(), 'gemini-3.5-flash', 'json_schema'], [groqAdapter(), 'llama-3.3-70b-versatile', 'json_schema'], [openRouterAdapter(), 'anthropic/claude-sonnet-4', 'tools']] as const) {
      const r = await generate(adapter, http, 'fake-key', { ...req, model, outputMode: mode });
      expect(JSON.parse(r.text), adapter.id).toEqual({ reply: 'echo: hello', changes: [], warnings: [] });
    }
  });

  it('reproduce a bad key, a rate limit, an outage and unknown routes', async () => {
    await expect(geminiAdapter().testKey(http, FAKE_INVALID_KEY)).rejects.toMatchObject({ code: 'auth', status: 400 });
    await expect(openRouterAdapter().testKey(http, FAKE_INVALID_KEY)).rejects.toMatchObject({ code: 'auth', status: 401 });
    await expect(groqAdapter().generateOnce(http, 'k', { ...req, model: 'fake-rate-limit' })).rejects.toMatchObject({ code: 'rate_limit', retryAfterS: 7 });
    await expect(geminiAdapter().generateOnce(http, 'k', { ...req, model: 'fake-unavailable' })).rejects.toMatchObject({ code: 'unavailable' });
    await expect(groqAdapter('https://api.groq.com/openai/v1/nope').listModels(http, 'k')).rejects.toMatchObject({ code: 'model_not_found' });
    await expect(geminiAdapter('https://example.com').listModels(http, 'k')).rejects.toMatchObject({ code: 'network' });
  });
});

describe('fakeAssistant (AI_FAKE=true: development and e2e)', () => {
  const ask = (request: string, template: object, sample?: string) =>
    fakeAssistant(buildUserMessage({ template: { ...EMPTY_TEMPLATE, ...template } as TemplateShape, request, sample: sample ? { file: 'leads_sept.csv', headers: sample.split(',') } : undefined })) as WireLike;
  type WireLike = { reply: string; changes: { op: string; key: string | null; column: { key: string; type: string; aliases: string[] } | null }[] };
  const tickets: TemplateShape = {
    ...EMPTY_TEMPLATE,
    name: 'T',
    columns: ['ticket_id', 'label', 'source_url', 'confidence'].map((key) => ({ key, name: key, type: 'text' as const, required: false, delimiter: null, aliases: [], rules: [] })),
  };

  it('understands a priority column, removals and required flags, and every answer passes the real checks', () => {
    const a = ask('Add a required priority column, remove source_url and make confidence required', tickets);
    expect(a.changes.map((c) => `${c.op} ${c.key ?? c.column?.key}`)).toEqual(['add_column priority', 'set_rule priority', 'remove_column source_url', 'update_column confidence']);
    expect(a.reply).toBe('(Fake assistant) Suggested: a required priority column (low, medium, high); removed source_url; confidence is now required.');
    const e = evaluateAnswer(tickets, wireAnswerSchema.parse(a));
    expect(e.problems).toEqual([]);
    expect(e.template.columns.map((c) => c.key)).toEqual(['ticket_id', 'label', 'priority', 'confidence']);
  });

  it('creates a template from CSV headers, guessing types', () => {
    const a = ask('Monthly CRM export', {}, 'Email Address,Name,Score,Signed up,Tags,Website');
    const e = evaluateAnswer(EMPTY_TEMPLATE, wireAnswerSchema.parse(a));
    expect(e.problems).toEqual([]);
    expect(e.template.name).toBe('Leads sept');
    expect(e.template.columns.map((c) => [c.key, c.type, c.aliases[0]])).toEqual([
      ['email_address', 'email', 'Email Address'],
      ['name', 'text', 'Name'],
      ['score', 'integer', 'Score'],
      ['signed_up', 'date', 'Signed up'],
      ['tags', 'multiselect', 'Tags'],
      ['website', 'url', 'Website'],
    ]);
  });

  it('anything else: a polite answer with no changes', () => {
    expect(ask('Translate the template to French', tickets)).toEqual({
      reply: '(Fake assistant) I only understand a few requests here: add a priority column, remove <column>, make <column> required.',
      changes: [],
      warnings: [],
    });
    expect((fakeAssistant('no template at all') as WireLike).changes).toEqual([]);
  });
});
