/**
 * AI_FAKE=true (development, tests, e2e; refused in production): an in-process `fetch` that answers like
 * Gemini, Groq and OpenRouter, so everything above the HTTP layer runs for real with no keys and no network.
 *
 * Built in code (not read from fixtures/) so it works from the bundled server too. The service answers with
 * `fakeAssistant` (below); tests pass their own script.
 *
 * Special keys and models reproduce errors: key "fake-invalid" → bad key; model "fake-rate-limit" → 429;
 * model "fake-unavailable" → 503.
 */
import type { AiProviderId } from '@datadesk/shared/api';
import { CATALOG } from './catalog.js';
import { GEMINI_BASE_URL } from './providers/gemini.js';
import { GROQ_BASE_URL, OPENROUTER_BASE_URL, TOOL_NAME } from './providers/openaiCompatible.js';

export const FAKE_KEYS: Record<AiProviderId, string> = { gemini: 'fake-gemini', groq: 'fake-groq', openrouter: 'fake-openrouter' };
export const FAKE_INVALID_KEY = 'fake-invalid';

export type FakeAnswer = (userText: string) => unknown;
const noChanges: FakeAnswer = () => ({ reply: 'This is a fake answer: nothing to change.', changes: [], warnings: [] });

const wire = (op: string, fields: object) => ({ op, key: null, after: null, column: null, rule: null, rule_type: null, template: null, ...fields });
const column = (fields: object) => ({ key: null, name: null, type: null, required: null, delimiter: null, aliases: null, ...fields });
const rule = (fields: object) => ({ severity: 'error', message: null, value: null, pattern: null, ignore_case: null, values: null, case_sensitive: null, ...fields });

/** A guess at a column type from a CSV header (for "create from a sample" in fake mode). */
function typeFromHeader(h: string): { type: string; delimiter: string | null } {
  if (/e-?mail/i.test(h)) return { type: 'email', delimiter: null };
  if (/date|signed|created|updated/i.test(h)) return { type: 'date', delimiter: null };
  if (/\b(score|count|qty|quantity|age|number)\b/i.test(h)) return { type: 'integer', delimiter: null };
  if (/url|link|website/i.test(h)) return { type: 'url', delimiter: null };
  if (/tags?$/i.test(h)) return { type: 'multiselect', delimiter: ';' };
  return { type: 'text', delimiter: null };
}

/**
 * The assistant used when AI_FAKE=true (local development without keys, and the e2e tests). Deterministic and
 * deliberately small: it understands "add a priority column", "remove <column>", "make <column> required", and
 * creating a template from CSV headers. Anything else gets a polite answer with no changes.
 */
export const fakeAssistant: FakeAnswer = (userText) => {
  const request = userText.slice(userText.lastIndexOf('Request: ') + 'Request: '.length).split('\n')[0];
  let template: { columns?: { key: string; name: string }[] } = {};
  try {
    template = JSON.parse(userText.slice(userText.indexOf('<template>') + 10, userText.indexOf('</template>')));
  } catch {
    /* no template in the message */
  }
  const columns = template.columns ?? [];
  const keys = columns.map((c) => c.key);
  const sample = /<csv_sample file="([^"]*)"[^>]*>\n([^\n]*)/.exec(userText);
  const changes: object[] = [];
  const done: string[] = [];

  if (sample && !columns.length) {
    const headers = sample[2].split(',').map((h) => h.replace(/^"|"$/g, '').trim()).filter(Boolean);
    const name = sample[1].replace(/\.csv$/i, '').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
    changes.push(wire('update_template', { template: { name, description: request.slice(0, 200), has_header_row: true, allow_extra_columns: true } }));
    const taken = new Set<string>();
    for (const h of headers) {
      let key = h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'column';
      if (!/^[a-z]/.test(key)) key = `col_${key}`;
      for (let n = 2; taken.has(key); n++) key = `${key}_${n}`;
      taken.add(key);
      changes.push(wire('add_column', { column: column({ key, name: key, required: false, aliases: [h], ...typeFromHeader(h) }) }));
    }
    done.push(`a template with ${headers.length} columns from ${sample[1]}`);
  }
  if (/priority/i.test(request) && !keys.includes('priority')) {
    changes.push(wire('add_column', { after: keys.includes('label') ? 'label' : null, column: column({ key: 'priority', name: 'priority', type: 'select', required: true, aliases: ['prio', 'urgency'] }) }));
    changes.push(wire('set_rule', { key: 'priority', rule: rule({ type: 'allowed_values', values: ['low', 'medium', 'high'], case_sensitive: false }) }));
    done.push('a required priority column (low, medium, high)');
  }
  for (const m of request.matchAll(/remove (?:the )?(?:column )?([a-z][a-z0-9_]*)/gi)) {
    if (keys.includes(m[1])) {
      changes.push(wire('remove_column', { key: m[1] }));
      done.push(`removed ${m[1]}`);
    }
  }
  for (const m of request.matchAll(/(?:make )?([a-z][a-z0-9_]*) (?:is |should be |must be )?(?:always )?required|make ([a-z][a-z0-9_]*) required/gi)) {
    const key = m[1] ?? m[2];
    if (keys.includes(key)) {
      changes.push(wire('update_column', { key, column: column({ required: true }) }));
      done.push(`${key} is now required`);
    }
  }
  return {
    reply: done.length
      ? `(Fake assistant) Suggested: ${done.join('; ')}.`
      : '(Fake assistant) I only understand a few requests here: add a priority column, remove <column>, make <column> required.',
    changes,
    warnings: [],
  };
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const curated = (p: AiProviderId) => CATALOG[p].map((e) => e.id);

export function createFakeFetch(answer: FakeAnswer = noChanges): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const base = `${url.origin}${url.pathname}`;
    const provider: AiProviderId | null = base.startsWith(GEMINI_BASE_URL)
      ? 'gemini'
      : base.startsWith(GROQ_BASE_URL)
        ? 'groq'
        : base.startsWith(OPENROUTER_BASE_URL)
          ? 'openrouter'
          : null;
    if (!provider) throw new TypeError(`fetch failed (AI_FAKE does not know ${url.host})`);
    const path = base.slice({ gemini: GEMINI_BASE_URL, groq: GROQ_BASE_URL, openrouter: OPENROUTER_BASE_URL }[provider].length);
    const key = provider === 'gemini' ? headers.get('x-goog-api-key') : headers.get('authorization')?.replace(/^Bearer /, '');

    if (key === FAKE_INVALID_KEY || !key) {
      return provider === 'gemini'
        ? json(400, { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } })
        : json(401, { error: { message: 'Invalid API Key', code: 401 } });
    }

    if (init?.method !== 'POST') {
      if (provider === 'gemini' && path === '/models') {
        const ids = [...curated('gemini'), 'gemini-2.5-flash'];
        return json(200, {
          models: [
            ...ids.map((id) => ({ name: `models/${id}`, displayName: id, inputTokenLimit: 1_048_576, supportedGenerationMethods: ['generateContent', 'countTokens'] })),
            { name: 'models/text-embedding-004', inputTokenLimit: 2048, supportedGenerationMethods: ['embedContent'] },
          ],
        });
      }
      if (provider === 'groq' && path === '/models') {
        return json(200, { object: 'list', data: [...curated('groq'), 'openai/gpt-oss-120b', 'whisper-large-v3'].map((id) => ({ id, active: true, context_window: 131_072 })) });
      }
      if (provider === 'openrouter' && path === '/models') {
        const params = (id: string) =>
          id.startsWith('anthropic/') ? ['max_tokens', 'temperature', 'tools', 'tool_choice'] : ['max_tokens', 'response_format', 'structured_outputs', 'tools'];
        return json(200, {
          data: [
            ...[...curated('openrouter'), 'openai/gpt-4o-mini'].map((id) => ({ id, name: id, context_length: 200_000, supported_parameters: params(id) })),
            { id: 'example/no-json', name: 'No JSON', context_length: 8192, supported_parameters: ['max_tokens'] },
          ],
        });
      }
      if (provider === 'openrouter' && path === '/key') return json(200, { data: { label: 'fake', usage: 0, limit: null } });
      return json(404, { error: { message: `AI_FAKE: no route for GET ${path}` } });
    }

    const model = provider === 'gemini' ? decodeURIComponent(/^\/models\/([^:]+):generateContent$/.exec(path)?.[1] ?? '') : body?.model;
    if (model === 'fake-rate-limit') return json(429, { error: { message: 'Rate limit reached (fake).', code: 429 } }, { 'retry-after': '7' });
    if (model === 'fake-unavailable') return json(503, { error: { message: 'Service unavailable (fake).' } });

    const userText =
      provider === 'gemini'
        ? (body?.contents?.at(-1)?.parts?.map((p: { text: string }) => p.text).join('') ?? '')
        : (body?.messages?.filter((m: { role: string }) => m.role === 'user').at(-1)?.content ?? '');
    const scripted = answer(userText);
    // a string is sent as the model's raw text (to imitate answers that aren't JSON at all)
    const text = typeof scripted === 'string' ? scripted : JSON.stringify(scripted);
    const usage = { prompt_tokens: Math.ceil(userText.length / 4), completion_tokens: Math.ceil(text.length / 4) };

    if (provider === 'gemini') {
      return json(200, {
        candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: usage.prompt_tokens, candidatesTokenCount: usage.completion_tokens },
      });
    }
    const message = body?.tools
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_fake', type: 'function', function: { name: TOOL_NAME, arguments: text } }] }
      : { role: 'assistant', content: text };
    return json(200, { id: 'fake', model, choices: [{ index: 0, message, finish_reason: body?.tools ? 'tool_calls' : 'stop' }], usage });
  };
}
