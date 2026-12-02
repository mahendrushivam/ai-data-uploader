/**
 * M6 (screen 12): users' own keys, AI settings and usage, against a real database. "Done when": keys are stored
 * only as ciphertext + fingerprint, never returned or logged, re-saving is recognised, a wrong key is refused,
 * deleting falls back to the workspace key, and other users see none of it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AiProviderInfo, AiSettings, AiUsage } from '@datadesk/shared/api';
import { buildApp } from '../app.js';
import { createDb } from '../db.js';
import { testConfig } from '../testing.js';
import { createFakeFetch } from './fake.js';

const DOMAIN = 'ai-settings-test.local';
const db = createDb(testConfig().DATABASE_URL);
const USER_KEY = 'gsk_user-own-groq-key-9876';
const WORKSPACE_KEY = 'gsk_workspace-groq-key-0000';

// Groq answers like the real thing; keys starting with "bad" are rejected, "down" means unreachable.
const seenKeys: string[] = [];
let unreachable = false;
const revoked = new Set<string>(); // keys the provider has since revoked
const fake = createFakeFetch(() => ({ reply: 'ok', changes: [], warnings: [] }));
const aiFetch: typeof fetch = async (input, init) => {
  const key = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? new Headers(init?.headers).get('x-goog-api-key') ?? '';
  seenKeys.push(key);
  if (unreachable) throw new TypeError('fetch failed');
  if (key.startsWith('bad') || revoked.has(key)) return new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
  return fake(input, init);
};

const logLines: string[] = [];
const logStream = new Writable({ write: (chunk, _e, done) => (logLines.push(String(chunk)), done()) });
const config = testConfig({ AI_ENABLED: 'true', GROQ_API_KEY: WORKSPACE_KEY, AI_KEYS_SECRET: randomBytes(32).toString('base64') });
const app = buildApp({ config, db, aiFetch, logStream });
let alice: { cookie: string; id: string };
let bob: { cookie: string; id: string };

async function signUp() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    remoteAddress: `10.7.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
    payload: { name: 'S', email: `${randomUUID()}@${DOMAIN}`, password: 'password123' },
  });
  return { cookie: `dd_session=${res.cookies.find((c) => c.name === 'dd_session')!.value}`, id: res.json().user.id as string };
}
const call = (who: { cookie: string }, method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, headers: { cookie: who.cookie }, payload });
const groqInfo = async (who: { cookie: string }) =>
  (await call(who, 'GET', '/api/ai/providers')).json<{ providers: AiProviderInfo[] }>().providers.find((p) => p.id === 'groq')!;

beforeAll(async () => {
  await app.ready();
  alice = await signUp();
  bob = await signUp();
});
beforeEach(() => {
  seenKeys.length = 0;
  unreachable = false;
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await app.close();
  await db.end();
});

describe('the user’s own keys', () => {
  it('before saving a key: the workspace key is used', async () => {
    expect(await groqInfo(alice)).toEqual({
      id: 'groq',
      name: 'Groq',
      state: 'workspace_key',
      keySource: 'workspace',
      last4: null,
      checkedAt: null,
      workspaceKey: true,
      userKeysEnabled: true,
    });
  });

  it('a key is checked, then stored encrypted with its fingerprint; the response shows only the last 4 characters', async () => {
    const res = await call(alice, 'PUT', '/api/ai/providers/groq/key', { apiKey: `  ${USER_KEY}  ` });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(USER_KEY);
    expect(res.json()).toMatchObject({ sameAsBefore: false, provider: { state: 'user_key', keySource: 'user', last4: '9876' } });
    expect(seenKeys).toEqual([USER_KEY]); // trimmed, and checked with the provider before saving

    const { rows } = await db.query('SELECT * FROM ai_provider_keys WHERE user_id = $1', [alice.id]);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(JSON.stringify(row)).not.toContain(USER_KEY);
    expect(row.key_ciphertext.toString('utf8')).not.toContain(USER_KEY);
    expect([row.key_iv.length, row.key_tag.length, row.key_fingerprint.length, row.key_last4, row.status]).toEqual([12, 16, 32, '9876', 'ok']);
  });

  it('saving the same key again is recognised by its fingerprint', async () => {
    expect((await call(alice, 'PUT', '/api/ai/providers/groq/key', { apiKey: USER_KEY })).json().sameAsBefore).toBe(true);
  });

  it('the assistant now uses the user’s key, and the request records which one (by fingerprint, never the key)', async () => {
    const res = await call(alice, 'POST', '/api/ai/template-assist', {
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      mode: 'edit',
      draft: { name: 'T', columns: [{ key: 'a', name: 'a', type: 'text' }] },
      message: 'hello',
    });
    expect(res.statusCode).toBe(200);
    expect(seenKeys.every((k) => k === USER_KEY)).toBe(true);
    const { rows } = await db.query('SELECT key_source, key_fingerprint FROM ai_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [alice.id]);
    const { rows: key } = await db.query('SELECT key_fingerprint FROM ai_provider_keys WHERE user_id = $1', [alice.id]);
    expect(rows[0].key_source).toBe('user');
    expect(rows[0].key_fingerprint.equals(key[0].key_fingerprint)).toBe(true);
  });

  it('another user still uses the workspace key, and can’t see or delete Alice’s key', async () => {
    expect(await groqInfo(bob)).toMatchObject({ state: 'workspace_key', keySource: 'workspace', last4: null });
    expect((await call(bob, 'DELETE', '/api/ai/providers/groq/key')).statusCode).toBe(404);
    expect((await groqInfo(alice)).keySource).toBe('user');
  });

  it('a wrong key is refused at the field and not saved', async () => {
    const res = await call(bob, 'PUT', '/api/ai/providers/groq/key', { apiKey: 'bad-key-12345' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'ai_key_rejected',
      message: 'Groq rejected this key. Check that you copied all of it.',
      fields: { apiKey: 'Groq rejected this key. Check that you copied all of it.' },
    });
    expect((await db.query('SELECT 1 FROM ai_provider_keys WHERE user_id = $1', [bob.id])).rowCount).toBe(0);
  });

  it('a key that can’t be checked (provider unreachable) is not saved either', async () => {
    unreachable = true;
    const res = await call(bob, 'PUT', '/api/ai/providers/groq/key', { apiKey: 'gsk_good-but-unchecked' });
    expect([res.statusCode, res.json().error.code]).toEqual([502, 'ai_network']);
    expect(res.json().error.message).toBe("The key couldn't be checked: Groq can't be reached right now. Try again in a moment. It was not saved.");
    expect((await db.query('SELECT 1 FROM ai_provider_keys WHERE user_id = $1', [bob.id])).rowCount).toBe(0);
  });

  it('malformed requests', async () => {
    expect((await call(bob, 'PUT', '/api/ai/providers/groq/key', { apiKey: 'short' })).json().error.fields).toEqual({ apiKey: 'Paste the whole key.' });
    expect((await call(bob, 'PUT', '/api/ai/providers/bard/key', { apiKey: 'long-enough-key' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: '/api/ai/providers/groq/key', payload: { apiKey: 'long-enough-key' } })).statusCode).toBe(401);
  });

  it('"Test connection" re-checks the key in use; a key the provider revoked is flagged "needs attention"', async () => {
    const ok = await call(alice, 'POST', '/api/ai/providers/groq/test');
    expect(ok.json()).toMatchObject({ check: { ok: true, message: 'Groq accepted the key.' }, provider: { state: 'user_key' } });
    expect(seenKeys).toEqual([USER_KEY]);

    revoked.add(USER_KEY);
    const bad = await call(alice, 'POST', '/api/ai/providers/groq/test');
    expect(bad.statusCode).toBe(200); // the check's result is data, not an HTTP error
    expect(bad.json()).toMatchObject({
      check: { ok: false, message: 'Groq rejected the API key. It may have been revoked or mistyped.' },
      provider: { state: 'needs_attention', keySource: 'user' },
    });
    expect((await db.query('SELECT status FROM ai_provider_keys WHERE user_id = $1', [alice.id])).rows[0].status).toBe('needs_attention');

    // the assistant reports it too (screen 17d), and a new key fixes it
    const assist = await call(alice, 'POST', '/api/ai/template-assist', { provider: 'groq', model: 'llama-3.3-70b-versatile', mode: 'edit', draft: { name: 'T', columns: [] }, message: 'x' });
    expect([assist.statusCode, assist.json().error.code]).toEqual([502, 'ai_auth']);
    revoked.delete(USER_KEY);
    expect((await call(alice, 'PUT', '/api/ai/providers/groq/key', { apiKey: USER_KEY })).json().provider.state).toBe('user_key');
  });

  it('a user key flagged while listing models shows in the picker and in Settings', async () => {
    revoked.add(USER_KEY);
    const models = await call(alice, 'GET', '/api/ai/models?refresh=1');
    expect(models.json().providers[1]).toMatchObject({ state: 'needs_attention', error: { code: 'auth' } });
    expect((await groqInfo(alice)).state).toBe('needs_attention');
    revoked.delete(USER_KEY);
    await call(alice, 'PUT', '/api/ai/providers/groq/key', { apiKey: USER_KEY });
  });

  it('no test possible without any key', async () => {
    const res = await call(bob, 'POST', '/api/ai/providers/gemini/test');
    expect([res.statusCode, res.json().error.code]).toEqual([400, 'ai_not_connected']);
  });

  it('deleting the key falls back to the workspace key', async () => {
    expect((await call(alice, 'DELETE', '/api/ai/providers/groq/key')).statusCode).toBe(204);
    expect(await groqInfo(alice)).toMatchObject({ state: 'workspace_key', keySource: 'workspace', last4: null });
  });

  it('keys never appear in the logs', () => {
    const log = logLines.join('');
    for (const k of [USER_KEY, WORKSPACE_KEY, 'bad-key-12345', 'gsk_good-but-unchecked']) expect(log, k).not.toContain(k);
  });
});

describe('settings and usage', () => {
  it('defaults: no default model, sample rows off', async () => {
    expect((await call(bob, 'GET', '/api/ai/settings')).json()).toEqual({ settings: { defaultModel: null, allowSampleRows: false } });
  });

  it('saves and returns them; rejects malformed values', async () => {
    const s: AiSettings = { defaultModel: { provider: 'gemini', model: 'gemini-3.5-flash' }, allowSampleRows: true };
    expect((await call(bob, 'PUT', '/api/ai/settings', s)).json()).toEqual({ settings: s });
    expect((await call(bob, 'GET', '/api/ai/settings')).json().settings).toEqual(s);
    expect((await call(bob, 'PUT', '/api/ai/settings', { defaultModel: null, allowSampleRows: false })).json().settings).toEqual({ defaultModel: null, allowSampleRows: false });
    expect((await call(bob, 'PUT', '/api/ai/settings', { defaultModel: { provider: 'bard', model: 'x' }, allowSampleRows: false })).statusCode).toBe(400);
    expect((await call(alice, 'GET', '/api/ai/settings')).json().settings.allowSampleRows).toBe(false); // per user
  });

  it('usage: this month’s requests, tokens and outcomes, by provider, and the current window', async () => {
    const u = await signUp();
    await db.query(
      `INSERT INTO ai_requests (user_id, provider, model, key_source, purpose, outcome, error_code, finished_at, input_tokens, output_tokens, changes_applied, changes_discarded, created_at)
       VALUES ($1, 'gemini', 'm', 'workspace', 'edit_template', 'ok', NULL, now(), 100, 10, 2, 1, now()),
              ($1, 'gemini', 'm', 'workspace', 'edit_template', 'ok', NULL, now(), 50, 5, 1, 0, now() - interval '40 minutes'),
              ($1, 'groq', 'm', 'workspace', 'create_template', 'invalid_output', 'invalid_output', now(), 30, 3, NULL, NULL, now())`,
      [u.id],
    );
    const usage = (await call(u, 'GET', '/api/ai/usage')).json<{ usage: AiUsage }>().usage;
    expect(usage.limit).toEqual({ max: 60, windowMinutes: 30, used: 2 });
    // The 40-minute-old request falls in last month if this runs in the first 40 minutes of a month.
    const old = usage.month.requests === 3 ? 1 : 0;
    expect(usage.month).toEqual({
      requests: 2 + old,
      applied: 2 + old,
      discarded: 1,
      inputTokens: 130 + 50 * old,
      outputTokens: 13 + 5 * old,
      byProvider: old ? [{ provider: 'gemini', requests: 2 }, { provider: 'groq', requests: 1 }] : [{ provider: 'gemini', requests: 1 }, { provider: 'groq', requests: 1 }],
    });
  });
});

describe('without AI_KEYS_SECRET', () => {
  it('users can’t save keys (the UI hides the field), and workspace keys still work', async () => {
    const plain = buildApp({ config: testConfig({ AI_ENABLED: 'true', GROQ_API_KEY: WORKSPACE_KEY }), db, aiFetch });
    await plain.ready();
    const res = await plain.inject({ method: 'PUT', url: '/api/ai/providers/groq/key', headers: { cookie: bob.cookie }, payload: { apiKey: 'gsk_anything-long' } });
    expect([res.statusCode, res.json().error.code]).toEqual([409, 'ai_user_keys_disabled']);
    const info = (await plain.inject({ method: 'GET', url: '/api/ai/providers', headers: { cookie: bob.cookie } })).json().providers[1];
    expect(info).toMatchObject({ state: 'workspace_key', userKeysEnabled: false });
    await plain.close();
  });
});
