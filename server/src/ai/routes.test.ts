/** GET /api/ai/providers and /api/ai/models against a real database (sessions), with fake provider HTTP. */
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiModelGroup, AiProviderStatus } from '@datadesk/shared/api';
import { buildApp } from '../app.js';
import { createDb } from '../db.js';
import { testConfig } from '../testing.js';
import { fixture, toResponse } from './testFetch.js';

const DOMAIN = 'ai-routes-test.local';
const GEMINI_KEY = 'AIza-gemini-secret-0001';
const db = createDb(testConfig().DATABASE_URL);

async function signUp(app: ReturnType<typeof buildApp>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    remoteAddress: `10.9.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
    payload: { name: 'AI tester', email: `${randomUUID()}@${DOMAIN}`, password: 'password123' },
  });
  return `dd_session=${res.cookies.find((c) => c.name === 'dd_session')!.value}`;
}

afterAll(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await db.end();
});

describe('AI_ENABLED=false (the default until release)', () => {
  it('the AI endpoints do not exist', async () => {
    const app = buildApp({ config: testConfig(), db });
    const cookie = await signUp(app);
    for (const url of ['/api/ai/providers', '/api/ai/models']) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect([url, res.statusCode, res.json().error.code]).toEqual([url, 404, 'not_found']);
    }
    await app.close();
  });
});

describe('AI_ENABLED=true', () => {
  const logLines: string[] = [];
  const logStream = new Writable({
    write(chunk, _enc, done) {
      logLines.push(String(chunk));
      done();
    },
  });
  let app: ReturnType<typeof buildApp>;
  let cookie: string;

  beforeAll(async () => {
    const config = testConfig({ AI_ENABLED: 'true', GEMINI_API_KEY: GEMINI_KEY, GROQ_API_KEY: 'groq-key-rejected' });
    // Gemini works; Groq's key is rejected, and its error text echoes the key (the log must not).
    const fetchImpl: typeof fetch = async (input) =>
      String(input).includes('googleapis')
        ? toResponse(fixture('gemini', 'models'))
        : toResponse({ status: 401, headers: {}, body: { error: { message: 'Invalid API Key: groq-key-rejected' } } });
    app = buildApp({ config, db, aiFetch: fetchImpl, logStream });
    await app.ready();
    cookie = await signUp(app);
  });
  afterAll(() => app.close());

  it('needs a session', async () => {
    for (const url of ['/api/ai/providers', '/api/ai/models']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    }
  });

  it('GET /api/ai/providers: which providers are connected', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ai/providers', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ providers: AiProviderStatus[] }>().providers.map((p) => [p.id, p.state])).toEqual([
      ['gemini', 'workspace_key'],
      ['groq', 'workspace_key'],
      ['openrouter', 'not_connected'],
    ]);
  });

  it('GET /api/ai/models: curated Gemini list, Groq explained, OpenRouter not connected; keys never in the response', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ai/models?refresh=1', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const [gemini, groq, openrouter] = res.json<{ providers: AiModelGroup[] }>().providers;
    expect(gemini.models.map((m) => m.id)).toEqual(['gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash']);
    expect(gemini.recommended).toBe('gemini-3.5-flash');
    expect(groq).toMatchObject({ state: 'needs_attention', models: [], error: { code: 'auth', message: 'Groq rejected the API key. It may have been revoked or mistyped.' } });
    expect(openrouter.state).toBe('not_connected');
    expect(res.body).not.toContain(GEMINI_KEY);
    expect(res.body).not.toContain('groq-key-rejected');
    // the providers endpoint now reflects the rejected key too
    const providers = await app.inject({ method: 'GET', url: '/api/ai/providers', headers: { cookie } });
    expect(providers.json<{ providers: AiProviderStatus[] }>().providers[1].state).toBe('needs_attention');
  });

  it('an invalid ?refresh value is ignored, not an error', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/ai/models?refresh=yes', headers: { cookie } })).statusCode).toBe(200);
  });

  it('logs: the provider error is there, keys and credentials are not', async () => {
    await app.inject({ method: 'GET', url: '/api/ai/providers', headers: { cookie, authorization: 'Bearer header-secret-9', 'x-goog-api-key': 'header-secret-8' } });
    const log = logLines.join('');
    expect(log).toContain('"msg":"AI provider error"');
    expect(log).toContain('"detail":"Invalid API Key: <REDACTED>"');
    for (const secret of [GEMINI_KEY, 'groq-key-rejected', 'header-secret-9', 'header-secret-8', cookie.split('=')[1]]) {
      expect(log, secret).not.toContain(secret);
    }
  });
});
