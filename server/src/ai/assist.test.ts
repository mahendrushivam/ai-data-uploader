/**
 * POST /api/ai/template-assist end to end: real database, real pipeline and provider adapters, fake provider HTTP.
 * Covers M3's "done when" (plan §5): valid, repaired and twice-invalid answers, provider errors, the 60-per-30-min
 * limit, ownership, sample-row privacy (A8), outcomes, and AI provenance on saved versions.
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TemplateAssistResponse } from '@datadesk/shared/api';
import { buildApp } from '../app.js';
import { createDb } from '../db.js';
import { testConfig } from '../testing.js';
import { createFakeFetch } from './fake.js';

const DOMAIN = 'ai-assist-test.local';
const db = createDb(testConfig().DATABASE_URL);

// ---------------------------------------------------------------- a scriptable provider

type Mode = 'answer' | 'rate_limit' | 'bad_key' | 'hang';
let mode: Mode = 'answer';
let script: (userText: string, call: number) => unknown = () => ({ reply: 'Nothing to change.', changes: [], warnings: [] });
let calls = 0;
const sent: { url: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
const fake = createFakeFetch((text) => script(text, ++calls));
const aiFetch: typeof fetch = async (input, init) => {
  if (init?.method === 'POST') {
    sent.push({ url: String(input), body: JSON.parse(String(init.body)) });
    if (mode === 'rate_limit') return new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429, headers: { 'retry-after': '7' } });
    if (mode === 'bad_key') return new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 });
    if (mode === 'hang') return new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  }
  return fake(input, init);
};
const answer = (...changes: object[]) => ({ reply: 'Done.', changes, warnings: [] });

// ---------------------------------------------------------------- app and users

const config = testConfig({ AI_ENABLED: 'true', GEMINI_API_KEY: 'test-gemini-key', AI_REQUEST_TIMEOUT_MS: '1000' });
const app = buildApp({ config, db, aiFetch });
let alice: { cookie: string; id: string };
let bob: { cookie: string; id: string };

async function signUp() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    remoteAddress: `10.8.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
    payload: { name: 'AI', email: `${randomUUID()}@${DOMAIN}`, password: 'password123' },
  });
  return { cookie: `dd_session=${res.cookies.find((c) => c.name === 'dd_session')!.value}`, id: res.json().user.id as string };
}

const TICKETS = {
  name: 'Support tickets',
  columns: [
    { key: 'ticket_id', name: 'ticket_id', type: 'integer', required: true, aliases: ['Ticket #', 'id'], rules: [{ type: 'unique', params: {} }] },
    { key: 'text', name: 'text', type: 'text', required: true, rules: [{ type: 'max_length', params: { value: 500 } }] },
    { key: 'confidence', name: 'confidence', type: 'number', rules: [{ type: 'max', params: { value: 1 } }] },
    { key: 'source_url', name: 'source_url', type: 'url' },
  ],
};

const assist = (who: { cookie: string }, over: object = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/ai/template-assist',
    headers: { cookie: who.cookie },
    payload: { provider: 'gemini', model: 'gemini-3.5-flash', mode: 'edit', draft: TICKETS, message: 'Make confidence required', ...over },
  });
const lastRequest = async (userId: string) =>
  (await db.query('SELECT * FROM ai_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [userId])).rows[0];

beforeAll(async () => {
  await app.ready();
  alice = await signUp();
  bob = await signUp();
});
beforeEach(() => {
  mode = 'answer';
  calls = 0;
  sent.length = 0;
});
afterAll(async () => {
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await app.close();
  await db.end();
});

// ---------------------------------------------------------------- answers

describe('answers', () => {
  it('a valid suggestion: strict changes, diff, request logged as ok (screen 14)', async () => {
    script = () =>
      answer(
        { op: 'add_column', after: 'text', column: { name: 'priority', type: 'select', required: true } },
        { op: 'set_rule', key: 'priority', rule: { type: 'allowed_values', values: ['low', 'medium', 'high'] } },
        { op: 'remove_column', key: 'source_url' },
        { op: 'update_column', key: 'confidence', column: { required: true } },
      );
    const res = await assist(alice);
    expect(res.statusCode).toBe(200);
    const body = res.json<TemplateAssistResponse>();
    expect(body).toMatchObject({ provider: 'gemini', model: 'gemini-3.5-flash', reply: 'Done.', repaired: false, notes: [], confirm: null, existingErrors: 0, sampleRowsSent: 0 });
    expect(body.changes.map((c) => c.op)).toEqual(['add_column', 'set_rule', 'remove_column', 'update_column']);
    expect(body.diff.counts).toEqual({ added: 1, removed: 1, changed: 1 });
    expect(body.usage.inputTokens).toBeGreaterThan(0);
    expect(await lastRequest(alice.id)).toMatchObject({
      id: body.requestId,
      outcome: 'ok',
      attempts: 1,
      error_code: null,
      provider: 'gemini',
      model: 'gemini-3.5-flash',
      key_source: 'workspace',
      purpose: 'edit_template',
      changes_proposed: 4,
    });
    // the prompt went to Gemini 3.5 Flash with the template in it
    expect(sent[0].url).toContain('/models/gemini-3.5-flash:generateContent');
    expect(sent[0].body.contents[0].parts[0].text).toContain('"key": "confidence"');
  });

  it('the real-run mistakes are fixed without a repair round (notes say what was adjusted)', async () => {
    script = () =>
      answer(
        { op: 'update_column', key: 'text', column: {}, rule: { type: 'max_length', value: '1000' } },
        { op: 'remove_column', key: 'ticket_id' },
        { op: 'add_column', column: { key: 'ticket_id', name: 'ticket_id', type: 'text' } },
        { op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: '^TCK-\\d{4,}$' } },
      );
    const body = (await assist(alice)).json<TemplateAssistResponse>();
    expect(body.repaired).toBe(false);
    expect(body.changes.map((c) => c.op)).toEqual(['set_rule', 'update_column', 'set_rule']);
    expect(body.notes).toHaveLength(2);
    expect(calls).toBe(1);
  });

  it('an answer that fails the checks is repaired once, with the problems sent back', async () => {
    script = (_text, n) =>
      n === 1
        ? answer({ op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: '^TCK-\\d+$' } })
        : answer({ op: 'update_column', key: 'ticket_id', column: { type: 'text' } }, { op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: '^TCK-\\d+$' } });
    const res = await assist(alice);
    expect(res.statusCode).toBe(200);
    expect(res.json<TemplateAssistResponse>().repaired).toBe(true);
    const repairPrompt: string = sent[1].body.contents[0].parts[0].text;
    expect(repairPrompt).toContain('<previous_answer>');
    expect(repairPrompt).toContain('- change 0: "Pattern (regex)" can\'t be used on a integer column.');
    expect(await lastRequest(alice.id)).toMatchObject({ outcome: 'repaired', attempts: 2 });
  });

  it('text that is not JSON is repaired too; a pattern RE2 can\'t run counts as a problem', async () => {
    script = (_t, n) => (n === 1 ? 'Sure! I made confidence required.' : answer({ op: 'set_rule', key: 'text', rule: { type: 'regex', pattern: '(?=x)' } }));
    const res = await assist(alice);
    expect(res.statusCode).toBe(422); // the second answer uses lookahead, which the worker's RE2 can't run
    expect(res.json().error).toMatchObject({
      code: 'ai_invalid_output',
      message: "The model's answer didn't fit the template format, even after one automatic retry. Nothing was changed.",
      details: { problems: ['text: This pattern uses a feature that is not supported (for example lookahead or backreferences).'] },
    });
    expect(sent[1].body.contents[0].parts[0].text).toContain("- answer: The answer is not valid JSON.");
    expect(await lastRequest(alice.id)).toMatchObject({ outcome: 'invalid_output', error_code: 'invalid_output', attempts: 2 });
  });

  it('create mode from a CSV sample: headers are sent, rows are not (sample rows are off by default)', async () => {
    script = () => answer({ op: 'update_template', template: { name: 'CRM leads' } }, { op: 'add_column', column: { name: 'email', type: 'email', aliases: ['Email Address'] } });
    const res = await assist(alice, {
      mode: 'create',
      draft: { name: '', columns: [] },
      message: 'Monthly CRM export',
      sample: { file: 'leads.csv', headers: ['Email Address', 'Name'], rows: [['ava@example.com', 'Ava']] },
    });
    const body = res.json<TemplateAssistResponse>();
    expect([res.statusCode, body.sampleRowsSent, body.diff.counts.added]).toEqual([200, 0, 1]);
    const prompt = JSON.stringify(sent[0].body);
    expect(prompt).toContain('Email Address,Name');
    expect(prompt).not.toContain('ava@example.com');
    expect(await lastRequest(alice.id)).toMatchObject({ purpose: 'create_template', template_id: null });
  });

  it('sample rows are sent only when the user allowed them (then capped at 200 characters a cell)', async () => {
    await db.query('INSERT INTO user_ai_settings (user_id, allow_sample_rows) VALUES ($1, true)', [bob.id]);
    script = () => answer();
    const res = await assist(bob, { sample: { file: 'f.csv', headers: ['a'], rows: [['x'.repeat(300)], ['short']] } });
    expect(res.json<TemplateAssistResponse>().sampleRowsSent).toBe(2);
    const prompt: string = sent[0].body.contents[0].parts[0].text;
    expect(prompt).toContain(`rows_included="2">\na\n${'x'.repeat(200)}\nshort\n`);
    expect(prompt).not.toContain('x'.repeat(201));
  });

  it('large removals come back with a confirmation request (screen 17g)', async () => {
    script = () => answer(...['ticket_id', 'text', 'confidence'].map((key) => ({ op: 'remove_column', key })));
    expect((await assist(alice)).json<TemplateAssistResponse>().confirm).toBe('This suggestion removes 3 of 4 columns.');
  });
});

// ---------------------------------------------------------------- provider errors

describe('provider errors become plain messages with the right status (screen 17)', () => {
  it('rate limited by the provider → 429 with the wait time', async () => {
    mode = 'rate_limit';
    const res = await assist(alice);
    expect([res.statusCode, res.headers['retry-after']]).toEqual([429, '7']);
    expect(res.json().error).toEqual({
      code: 'ai_rate_limit',
      message: 'Gemini is limiting requests on this key. Try again in 7 s.',
      details: { provider: 'gemini', retryAfterS: 7 },
    });
    expect(await lastRequest(alice.id)).toMatchObject({ outcome: 'rate_limited', error_code: 'rate_limit' });
  });

  it('a rejected key → 502 (never 401, which would sign the user out)', async () => {
    mode = 'bad_key';
    const res = await assist(alice);
    expect([res.statusCode, res.json().error.code, res.json().error.message]).toEqual([502, 'ai_auth', 'Gemini rejected the API key. It may have been revoked or mistyped.']);
    expect(await lastRequest(alice.id)).toMatchObject({ outcome: 'provider_error', error_code: 'auth' });
  });

  it('no answer in time → 504', async () => {
    mode = 'hang';
    const res = await assist(alice);
    expect([res.statusCode, res.json().error.code]).toEqual([504, 'ai_timeout']);
    expect(await lastRequest(alice.id)).toMatchObject({ outcome: 'timeout', error_code: 'timeout' });
  });

  it('a provider that is not connected, or a model it does not offer → 400', async () => {
    expect((await assist(alice, { provider: 'groq', model: 'llama-3.3-70b-versatile' })).json().error.code).toBe('ai_not_connected');
    expect((await assist(alice, { model: 'gemini-9-ultra' })).json().error).toMatchObject({ code: 'ai_model_not_found' });
    expect(sent).toHaveLength(0);
  });

  it('the browser going away cancels the provider call', async () => {
    mode = 'hang';
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const ctl = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/api/ai/template-assist`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { cookie: bob.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', model: 'gemini-3.5-flash', mode: 'edit', draft: TICKETS, message: 'x' }),
    }).catch((e) => e);
    const poll = async (until: (row: { outcome: string } | undefined) => boolean) => {
      let row;
      for (let i = 0; i < 100 && !until(row); i++) {
        await new Promise((r) => setTimeout(r, 10));
        row = (await db.query("SELECT * FROM ai_requests WHERE user_id = $1 AND outcome IN ('in_progress', 'cancelled', 'timeout') ORDER BY created_at DESC LIMIT 1", [bob.id])).rows[0];
      }
      return row;
    };
    await poll((row) => row?.outcome === 'in_progress'); // the provider call has started
    ctl.abort();
    await pending;
    expect(await poll((row) => row?.outcome === 'cancelled')).toMatchObject({ outcome: 'cancelled', error_code: 'cancelled' });
  });
});

// ---------------------------------------------------------------- access and input

describe('access and input', () => {
  it('needs a session; another user’s (or an unknown) template is not found', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/ai/template-assist', payload: {} })).statusCode).toBe(401);
    const t = await app.inject({ method: 'POST', url: '/api/templates', headers: { cookie: bob.cookie }, payload: TICKETS });
    expect((await assist(alice, { templateId: t.json().template.id })).statusCode).toBe(404);
    expect((await assist(alice, { templateId: randomUUID() })).statusCode).toBe(404);
    expect((await assist(bob, { templateId: t.json().template.id })).statusCode).toBe(200);
  });

  it('rejects malformed requests with a field message', async () => {
    expect((await assist(alice, { message: '  ' })).json().error).toMatchObject({ code: 'validation_failed', fields: { message: 'Type a request.' } });
    expect((await assist(alice, { provider: 'bard' })).statusCode).toBe(400);
    expect((await assist(alice, { history: Array(11).fill({ role: 'user', content: 'x' }) })).statusCode).toBe(400);
    expect((await assist(alice, { draft: { name: 'x', columns: Array(201).fill(TICKETS.columns[0]) } })).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------- our own limit (decision C4)

describe('60 requests per user per 30 minutes', () => {
  it('the 61st request in 30 minutes is refused with the wait time; older requests do not count', async () => {
    const user = await signUp();
    // 40 requests 31 minutes ago (outside the window) and 55 within it
    await db.query(
      `INSERT INTO ai_requests (user_id, provider, model, key_source, purpose, outcome, finished_at, created_at)
       SELECT $1, 'gemini', 'm', 'workspace', 'edit_template', 'ok', now(), now() - interval '31 minutes' FROM generate_series(1, 40)`,
      [user.id],
    );
    await db.query(
      `INSERT INTO ai_requests (user_id, provider, model, key_source, purpose, outcome, finished_at, created_at)
       SELECT $1, 'gemini', 'm', 'workspace', 'edit_template', 'ok', now(), now() - interval '20 minutes' FROM generate_series(1, 55)`,
      [user.id],
    );
    script = () => answer();
    // 10 at once: exactly 5 get through (the per-user lock makes the count exact)
    const burst = await Promise.all(Array.from({ length: 10 }, () => assist(user)));
    expect(burst.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 429, 429, 429, 429, 429]);
    const refused = burst.find((r) => r.statusCode === 429)!;
    expect(refused.json().error).toMatchObject({
      code: 'ai_request_limit',
      message: "You've used the assistant 60 times in the last 30 minutes. Try again in 10 minutes.",
    });
    const wait = Number(refused.headers['retry-after']);
    expect(wait).toBeGreaterThan(9 * 60);
    expect(wait).toBeLessThanOrEqual(10 * 60);
    expect(refused.json().error.details.retryAfterS).toBe(wait);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM ai_requests WHERE user_id = $1 AND created_at > now() - interval '30 minutes'`, [user.id]);
    expect(rows[0].n).toBe(60);
  });

  it('every outcome counts, including errors (they cost quota too)', async () => {
    const small = buildApp({ config: testConfig({ AI_ENABLED: 'true', GEMINI_API_KEY: 'k', AI_MAX_REQUESTS_PER_WINDOW: '2' }), db, aiFetch });
    await small.ready();
    mode = 'bad_key';
    const send = () => small.inject({ method: 'POST', url: '/api/ai/template-assist', headers: { cookie: alice.cookie }, payload: { provider: 'gemini', model: 'gemini-3.5-flash', mode: 'edit', draft: TICKETS, message: 'x' } });
    await db.query('DELETE FROM ai_requests WHERE user_id = $1', [alice.id]);
    expect([(await send()).statusCode, (await send()).statusCode, (await send()).statusCode]).toEqual([502, 502, 429]);
    await small.close();
  });
});

// ---------------------------------------------------------------- outcomes and provenance

describe('outcomes and AI provenance', () => {
  it('records what the user did with a suggestion (own successful requests only)', async () => {
    script = () => answer({ op: 'update_column', key: 'confidence', column: { required: true } });
    const { requestId } = (await assist(alice)).json<TemplateAssistResponse>();
    const post = (who: { cookie: string }, id: string) =>
      app.inject({ method: 'POST', url: `/api/ai/requests/${id}/outcome`, headers: { cookie: who.cookie }, payload: { applied: 1, discarded: 0 } });
    expect((await post(alice, requestId)).statusCode).toBe(204);
    expect((await post(bob, requestId)).statusCode).toBe(404);
    expect((await post(alice, 'not-a-uuid')).statusCode).toBe(404);
    const { rows } = await db.query('SELECT changes_applied, changes_discarded FROM ai_requests WHERE id = $1', [requestId]);
    expect(rows[0]).toEqual({ changes_applied: 1, changes_discarded: 0 });
  });

  it('a saved version records which models helped; ids that are not the user’s own successes are ignored', async () => {
    await db.query('DELETE FROM ai_requests WHERE user_id = $1', [alice.id]); // stay under the limit
    script = () => answer();
    const mine = (await assist(alice)).json<TemplateAssistResponse>().requestId;
    const mine2 = (await assist(alice, { model: 'gemini-3.6-flash' })).json<TemplateAssistResponse>().requestId;
    const theirs = (await assist(bob)).json<TemplateAssistResponse>().requestId;
    mode = 'bad_key';
    await assist(alice);
    const failed = (await lastRequest(alice.id)).id;

    const created = await app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: { cookie: alice.cookie },
      payload: { ...TICKETS, name: `AI made ${randomUUID().slice(0, 6)}`, aiRequestIds: [mine, mine2, theirs, failed, randomUUID()] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().template.aiAssist).toEqual({
      models: [
        { provider: 'gemini', model: 'gemini-3.5-flash' },
        { provider: 'gemini', model: 'gemini-3.6-flash' },
      ],
      requests: 2,
    });
    const saved = await app.inject({ method: 'PUT', url: `/api/templates/${created.json().template.id}`, headers: { cookie: alice.cookie }, payload: { ...TICKETS, name: created.json().template.name } });
    expect([saved.json().template.version, saved.json().template.aiAssist]).toEqual([2, null]);
    expect((await app.inject({ method: 'POST', url: '/api/templates', headers: { cookie: alice.cookie }, payload: { ...TICKETS, aiRequestIds: ['x'] } })).statusCode).toBe(400);
  });
});
