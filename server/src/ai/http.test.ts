import { describe, expect, it } from 'vitest';
import { AiError, classifyError, userMessage } from './errors.js';
import { createAiHttp, type Exchange } from './http.js';
import { fixture, scriptedFetch } from './testFetch.js';
import type { AiErrorCode, AiProviderId } from '@datadesk/shared/api';

describe('classifyError', () => {
  const table: [AiProviderId, string, AiErrorCode, number | null][] = [
    ['gemini', 'error-invalid-key', 'auth', null], // Gemini: HTTP 400 + API_KEY_INVALID
    ['gemini', 'error-rate-limit', 'rate_limit', 18], // RetryInfo.retryDelay "18s"
    ['gemini', 'error-model-not-found', 'model_not_found', null],
    ['groq', 'error-invalid-key', 'auth', null],
    ['groq', 'error-rate-limit', 'rate_limit', 18], // retry-after header
    ['groq', 'error-model-not-found', 'model_not_found', null],
    ['groq', 'error-json-schema-unsupported', 'unsupported_format', null],
    ['openrouter', 'error-invalid-key', 'auth', null],
    ['openrouter', 'error-rate-limit', 'rate_limit', null], // no delay given
    ['openrouter', 'error-no-credits', 'no_credits', null],
    ['openrouter', 'error-model-not-found', 'model_not_found', null], // 400 "not a valid model ID"
  ];
  it.each(table)('%s %s → %s', (provider, name, code, retry) => {
    const f = fixture(provider, name);
    const e = classifyError(provider, f.status, f.headers, f.body);
    expect(e).toBeInstanceOf(AiError);
    expect([e.code, e.retryAfterS, e.status]).toEqual([code, retry, f.status]);
  });

  it('maps other statuses, keeps the provider text for logs and caps it', () => {
    expect(classifyError('groq', 400, {}, { error: { message: 'max_tokens too large' } })).toMatchObject({ code: 'bad_request', message: 'max_tokens too large' });
    expect(classifyError('groq', 503, {}, '<html>Service Unavailable</html>')).toMatchObject({ code: 'unavailable', message: '<html>Service Unavailable</html>' });
    expect(classifyError('openrouter', 403, {}, null)).toMatchObject({ code: 'auth', message: 'HTTP 403' });
    expect(classifyError('gemini', 400, {}, { error: { message: 'Invalid JSON payload' } }).code).toBe('bad_request');
    expect(classifyError('gemini', 302, {}, '').code).toBe('unexpected');
    expect(classifyError('groq', 500, {}, 'x'.repeat(1000)).message).toHaveLength(300);
    expect(classifyError('groq', 429, { 'retry-after': '2.5' }, {}).retryAfterS).toBe(3);
    expect(classifyError('groq', 429, { 'retry-after': 'soon' }, {}).retryAfterS).toBeNull();
  });
});

describe('userMessage (what the UI shows, never the raw provider text)', () => {
  it.each([
    ['auth', null, 'Gemini rejected the API key. It may have been revoked or mistyped.'],
    ['rate_limit', 18, 'Gemini is limiting requests on this key. Try again in 18 s.'],
    ['rate_limit', null, 'Gemini is limiting requests on this key. Try again shortly.'],
    ['no_credits', null, 'Gemini says the account has run out of credit.'],
    ['model_not_found', null, "Gemini doesn't offer this model (any more). Choose another one."],
    ['unsupported_format', null, "This Gemini model can't return the structured answers the assistant needs. Choose another one."],
    ['filtered', null, 'Gemini blocked the answer with its safety filter. Try rephrasing the request.'],
    ['timeout', null, "Gemini didn't answer in time. Try again, or choose a faster model."],
    ['network', null, "Gemini can't be reached right now. Try again in a moment."],
    ['unavailable', null, "Gemini can't be reached right now. Try again in a moment."],
    ['not_connected', null, "Gemini isn't connected. Add an API key in Settings."],
    ['model_not_allowed', null, "This model isn't enabled on this DataDesk server."],
    ['bad_request', null, 'Gemini returned an unexpected answer. Try again.'],
  ] as [AiErrorCode, number | null, string][])('%s', (code, retry, text) => {
    expect(userMessage(new AiError(code, 'raw provider text', { retryAfterS: retry }), 'gemini')).toBe(text);
  });
});

describe('createAiHttp', () => {
  const req = { provider: 'groq' as const, name: 'models', method: 'GET' as const, url: 'https://api.groq.com/openai/v1/models', headers: { authorization: 'Bearer k' } };
  const ok = { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '99', 'set-cookie': 'x=1' }, body: { data: [] } };
  const down = { status: 503, headers: {}, body: 'Service Unavailable' };

  it('returns the parsed body, keeps only useful headers, and reports the exchange without request headers', async () => {
    const seen: Exchange[] = [];
    const f = scriptedFetch('groq', [ok]);
    const http = createAiHttp({ fetch: f.fetch, timeoutMs: 1000, onExchange: (_p, e) => seen.push(e) });
    const ex = await http(req);
    expect(ex.response).toEqual({ status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '99' }, body: { data: [] } });
    expect(f.calls[0].headers).toMatchObject({ authorization: 'Bearer k', accept: 'application/json' });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain('Bearer k');
  });

  it('sends JSON bodies and keeps non-JSON answers as text', async () => {
    const f = scriptedFetch('groq', [{ status: 502, headers: {}, body: '<html>Bad gateway</html>' }, { status: 400, headers: {}, body: '' }]);
    const http = createAiHttp({ fetch: f.fetch, timeoutMs: 1000, retryDelayMs: 0 });
    const ex = await http({ ...req, method: 'POST', body: { a: 1 } });
    expect(f.calls[0]).toMatchObject({ method: 'POST', body: { a: 1 }, headers: { 'content-type': 'application/json' } });
    expect(ex.response).toMatchObject({ status: 400, body: null }); // the retry's answer
  });

  it('retries a 5xx once, then gives up', async () => {
    const f = scriptedFetch('groq', [down, ok]);
    expect((await createAiHttp({ fetch: f.fetch, timeoutMs: 1000, retryDelayMs: 0 })(req)).attempt).toBe(2);
    const g = scriptedFetch('groq', [down, down]);
    const last = await createAiHttp({ fetch: g.fetch, timeoutMs: 1000, retryDelayMs: 0 })(req);
    expect([last.response.status, g.calls.length]).toEqual([503, 2]);
  });

  it('retries a network failure once', async () => {
    const f = scriptedFetch('groq', [new TypeError('fetch failed'), ok]);
    expect((await createAiHttp({ fetch: f.fetch, timeoutMs: 1000, retryDelayMs: 1 })(req)).response.status).toBe(200);
    const g = scriptedFetch('groq', [new TypeError('fetch failed'), new TypeError('fetch failed')]);
    await expect(createAiHttp({ fetch: g.fetch, timeoutMs: 1000, retryDelayMs: 0 })(req)).rejects.toMatchObject({ code: 'network' });
  });

  it('never retries a 4xx', async () => {
    const f = scriptedFetch('groq', ['error-rate-limit']);
    expect((await createAiHttp({ fetch: f.fetch, timeoutMs: 1000, retryDelayMs: 0 })(req)).response.status).toBe(429);
    expect(f.calls).toHaveLength(1);
  });

  it('times out without retrying (the user already waited)', async () => {
    let calls = 0;
    const hang: typeof fetch = (_u, init) => {
      calls++;
      return new Promise((_r, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    };
    await expect(createAiHttp({ fetch: hang, timeoutMs: 20, retryDelayMs: 0 })(req)).rejects.toMatchObject({ code: 'timeout', message: 'No answer within 0.02 s.' });
    expect(calls).toBe(1);
  });

  it('a cancelled request reports that, and is not retried', async () => {
    const ctl = new AbortController();
    const hang: typeof fetch = (_u, init) => new Promise((_r, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const p = createAiHttp({ fetch: hang, timeoutMs: 5000, retryDelayMs: 0 })({ ...req, signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'timeout', message: 'The request was cancelled.' });
  });
});
