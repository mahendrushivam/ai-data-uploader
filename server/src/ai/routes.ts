/**
 * AI endpoints (plan §4.6). Registered only when AI_ENABLED=true, so with the feature off they are plain 404s.
 *   GET  /api/ai/providers            which providers are connected (M1)
 *   GET  /api/ai/models               their curated models (M1)
 *   POST /api/ai/template-assist      a suggestion for the template being edited or created (M3)
 *   POST /api/ai/requests/:id/outcome what the user did with it (M3)
 *   PUT|DELETE /api/ai/providers/:provider/key, POST /api/ai/providers/:provider/test   the user's own keys (M6)
 *   GET|PUT /api/ai/settings, GET /api/ai/usage                                        settings and usage (M6)
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { MAX_HISTORY, type CsvSample } from '@datadesk/shared/aiPrompt';
import type { AiErrorCode, AiProviderId, AiProviderInfo, AiSettings, TemplateAssistResponse } from '@datadesk/shared/api';
import { COLUMN_TYPES, MULTI_DELIMITERS, RULE_TYPES } from '@datadesk/shared/rules';
import type { TemplateShape } from '@datadesk/shared/templateChanges';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { requireUser } from '../auth/routes.js';
import { HttpError, parseBody } from '../http.js';
import { re2Compiler } from '../re2.js';
import { getTemplate } from '../templates/repo.js';
import { INVALID_OUTPUT_MESSAGE, runAssist, type AssistOutcome } from './assist.js';
import { AiError, userMessage } from './errors.js';
import { beginRequest, finishRequest, recordOutcome, type RequestOutcome } from './requests.js';
import type { KeyCrypto } from './keyCrypto.js';
import { PROVIDER_NAMES, type AiService, type UserKeys } from './service.js';
import { deleteUserKey, getAiSettings, getAiUsage, loadUserKeys, markUserKey, saveAiSettings, saveUserKey } from './userKeys.js';

const modelsQuery = z.object({ refresh: z.enum(['0', '1']).optional() });

// The builder's draft: the template shape, but not necessarily valid yet (the assistant may be asked to fix it).
const looseRule = z.object({
  type: z.enum(RULE_TYPES),
  params: z.record(z.unknown()).default({}),
  severity: z.enum(['error', 'warning']).default('error'),
  message: z.string().max(300).optional(),
});
const looseColumn = z.object({
  key: z.string().max(63),
  name: z.string().max(100),
  type: z.enum(COLUMN_TYPES),
  required: z.boolean().default(false),
  delimiter: z.enum(MULTI_DELIMITERS).nullable().default(null),
  aliases: z.array(z.string().max(100)).max(20).default([]),
  rules: z.array(looseRule).max(RULE_TYPES.length).default([]),
});
const assistBody = z.object({
  provider: z.enum(['gemini', 'groq', 'openrouter']),
  model: z.string().trim().min(1).max(200),
  mode: z.enum(['edit', 'create']),
  /** the saved template being edited (ownership is checked); omitted for a new template */
  templateId: z.string().uuid().optional(),
  draft: z.object({
    name: z.string().max(100),
    description: z.string().max(1000).optional(),
    hasHeaderRow: z.boolean().default(true),
    allowExtraColumns: z.boolean().default(true),
    columns: z.array(looseColumn).max(200),
  }),
  message: z.string().trim().min(1, 'Type a request.').max(2000, 'Keep the request under 2,000 characters.'),
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) })).max(MAX_HISTORY).default([]),
  sample: z
    .object({
      file: z.string().max(200),
      headers: z.array(z.string().max(200)).min(1).max(200),
      rows: z.array(z.array(z.string()).max(200)).max(20).optional(),
    })
    .optional(),
});
const outcomeBody = z.object({ applied: z.number().int().min(0).max(1000), discarded: z.number().int().min(0).max(1000) });
const providerParam = z.object({ provider: z.enum(['gemini', 'groq', 'openrouter']) });
const keyBody = z.object({ apiKey: z.string().trim().min(8, 'Paste the whole key.').max(500, 'That is too long to be an API key.') });
const settingsBody = z.object({
  defaultModel: z.object({ provider: z.enum(['gemini', 'groq', 'openrouter']), model: z.string().trim().min(1).max(200) }).nullable(),
  allowSampleRows: z.boolean(),
});

/** Provider problems → HTTP. Never 401: the web app treats 401 as "your session ended". */
const STATUS: Partial<Record<AiErrorCode, number>> = {
  rate_limit: 429,
  timeout: 504,
  not_connected: 400,
  model_not_allowed: 400,
  model_not_found: 400,
  unsupported_format: 400,
};

function providerError(e: AiError, provider: AiProviderId, reply: FastifyReply): HttpError {
  if (e.retryAfterS !== null) reply.header('Retry-After', String(e.retryAfterS));
  return new HttpError(STATUS[e.code] ?? 502, `ai_${e.code}`, userMessage(e, provider), undefined, { provider, retryAfterS: e.retryAfterS });
}

const CELL_LIMIT = 200;

export async function aiRoutes(app: FastifyInstance, { ai, db, config, keyCrypto }: { ai: AiService; db: Db; config: Config; keyCrypto: KeyCrypto | null }) {
  const keysOf = (userId: string) => loadUserKeys(db, userId, keyCrypto, app.log);

  /** What the user may see about each provider (never a key). */
  async function providerInfo(userId: string, loaded?: Awaited<ReturnType<typeof keysOf>>): Promise<AiProviderInfo[]> {
    const { keys, info } = loaded ?? (await keysOf(userId));
    return ai.statuses(keys).map((s) => ({
      ...s,
      // a saved key that can't be decrypted any more needs the user's attention even if a workspace key takes over
      state: info[s.id]?.unreadable ? 'needs_attention' : s.state,
      keySource: ai.resolve(s.id, keys)?.source ?? null,
      last4: info[s.id]?.last4 ?? null,
      checkedAt: info[s.id]?.checkedAt ?? null,
      workspaceKey: ai.hasWorkspaceKey(s.id),
      userKeysEnabled: keyCrypto !== null,
    }));
  }

  /** A rejected user key is flagged in Settings and the picker (screen 17d). */
  const flagIfRejected = async (userId: string, provider: AiProviderId, keys: UserKeys, code: AiErrorCode) => {
    if (code === 'auth' && ai.resolve(provider, keys)?.source === 'user') await markUserKey(db, userId, provider, 'needs_attention');
  };

  const provider = (req: { params: unknown }): AiProviderId => {
    const p = providerParam.safeParse(req.params);
    if (!p.success) throw new HttpError(404, 'not_found', 'Not found.');
    return p.data.provider;
  };

  app.get('/api/ai/providers', async (req) => ({ providers: await providerInfo(requireUser(req).id) }));

  /** Models grouped by provider for the picker (screen 13). `?refresh=1` re-fetches lists older than 30 s. */
  app.get('/api/ai/models', async (req) => {
    const user = requireUser(req);
    const q = modelsQuery.safeParse(req.query);
    const { keys } = await keysOf(user.id);
    const groups = await ai.models(keys, { refresh: q.success && q.data.refresh === '1' });
    for (const g of groups) if (g.error) await flagIfRejected(user.id, g.id, keys, g.error.code);
    return { providers: groups };
  });

  app.post('/api/ai/template-assist', async (req, reply): Promise<TemplateAssistResponse> => {
    const user = requireUser(req);
    const body = parseBody(assistBody, req);
    if (body.templateId && !(await getTemplate(db, user.id, body.templateId))) {
      throw new HttpError(404, 'not_found', 'Template not found.');
    }

    // Sample rows only if the user allowed them in Settings AND sent them for this file (plan §3, A8).
    let sampleRowsSent = 0;
    let sample: CsvSample | undefined = body.sample && { file: body.sample.file, headers: body.sample.headers };
    if (sample && body.sample?.rows?.length) {
      const { rows } = await db.query<{ allow: boolean }>('SELECT allow_sample_rows AS allow FROM user_ai_settings WHERE user_id = $1', [user.id]);
      if (rows[0]?.allow) {
        sample = { ...sample, rows: body.sample.rows.map((r) => r.map((c) => c.slice(0, CELL_LIMIT))) };
        sampleRowsSent = sample.rows!.length;
      }
    }

    // Not connected: refuse before it counts against the user's limit.
    const { keys } = await keysOf(user.id);
    const resolved = ai.resolve(body.provider, keys);
    if (!resolved) throw providerError(new AiError('not_connected', 'not connected', { provider: body.provider }), body.provider, reply);

    const started = await beginRequest(
      db,
      {
        userId: user.id,
        provider: body.provider,
        model: body.model,
        purpose: body.mode === 'create' ? 'create_template' : 'edit_template',
        templateId: body.templateId ?? null,
        keySource: resolved.source,
        keyFingerprint: resolved.fingerprint,
      },
      { max: config.AI_MAX_REQUESTS_PER_WINDOW, windowMinutes: config.AI_RATE_WINDOW_MINUTES },
    );
    if (!started.ok) {
      reply.header('Retry-After', String(started.retryAfterS));
      const minutes = Math.ceil(started.retryAfterS / 60);
      throw new HttpError(
        429,
        'ai_request_limit',
        `You've used the assistant ${config.AI_MAX_REQUESTS_PER_WINDOW} times in the last ${config.AI_RATE_WINDOW_MINUTES} minutes. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        undefined,
        { retryAfterS: started.retryAfterS },
      );
    }

    // Stop paying for an answer nobody will read: cancel the provider call if the browser goes away.
    const cancel = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) cancel.abort();
    });
    if (req.raw.socket?.destroyed) cancel.abort(); // it left before the listener was attached

    const finish = (outcome: RequestOutcome, extra: Partial<Parameters<typeof finishRequest>[2]> = {}) =>
      finishRequest(db, started.id, { outcome, attempts: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0, changesProposed: 0, ...extra });

    let outcome: AssistOutcome;
    try {
      outcome = await runAssist(
        (r) => ai.generate(body.provider, body.model, r, keys),
        { template: body.draft as TemplateShape, request: body.message, history: body.history, sample },
        { regex: re2Compiler, signal: cancel.signal },
      );
    } catch (e) {
      if (!(e instanceof AiError)) {
        await finish('provider_error', { errorCode: 'internal' });
        throw e;
      }
      await flagIfRejected(user.id, body.provider, keys, e.code);
      const code = cancel.signal.aborted ? 'cancelled' : e.code;
      await finish(code === 'cancelled' ? 'cancelled' : code === 'timeout' ? 'timeout' : code === 'rate_limit' ? 'rate_limited' : 'provider_error', { errorCode: code });
      throw providerError(e, body.provider, reply);
    }

    const usage = outcome.usage;
    const common = { attempts: outcome.attempts.length, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, latencyMs: usage.latencyMs };
    if (!outcome.ok) {
      await finish('invalid_output', { ...common, errorCode: 'invalid_output' });
      throw new HttpError(422, 'ai_invalid_output', INVALID_OUTPUT_MESSAGE, undefined, {
        problems: outcome.problems.slice(0, 5).map((p) => p.message),
      });
    }
    const e = outcome.evaluation;
    await finish(outcome.repaired ? 'repaired' : 'ok', { ...common, changesProposed: e.changes.length });
    return {
      requestId: started.id,
      provider: body.provider,
      model: body.model,
      reply: outcome.reply,
      changes: e.changes,
      notes: e.notes,
      warnings: e.warnings,
      confirm: e.confirm,
      diff: e.diff,
      existingErrors: e.existingErrors,
      repaired: outcome.repaired,
      sampleRowsSent,
      usage,
    };
  });

  app.post('/api/ai/requests/:id/outcome', async (req, reply) => {
    const user = requireUser(req);
    const id = z.string().uuid().safeParse((req.params as { id?: string }).id);
    const body = parseBody(outcomeBody, req);
    if (!id.success || !(await recordOutcome(db, user.id, id.data, body))) throw new HttpError(404, 'not_found', 'Not found.');
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- the user's own keys (M6, screen 12)

  /** Checks the key with the provider first; only a key that works is stored (encrypted, plus its fingerprint). */
  app.put('/api/ai/providers/:provider/key', async (req) => {
    const user = requireUser(req);
    const p = provider(req);
    const { apiKey } = parseBody(keyBody, req);
    if (!keyCrypto) {
      throw new HttpError(409, 'ai_user_keys_disabled', "Personal API keys aren't enabled on this server. Ask your administrator to set AI_KEYS_SECRET.");
    }
    try {
      await ai.testKey(p, apiKey);
    } catch (e) {
      if (!(e instanceof AiError)) throw e;
      // A rate-limited check still proves the key is valid; anything else means we can't vouch for it.
      if (e.code === 'auth') {
        const message = `${PROVIDER_NAMES[p]} rejected this key. Check that you copied all of it.`;
        throw new HttpError(400, 'ai_key_rejected', message, { apiKey: message });
      }
      if (e.code !== 'rate_limit') {
        throw new HttpError(502, `ai_${e.code}`, `The key couldn't be checked: ${userMessage(e, p)} It was not saved.`, undefined, { provider: p });
      }
    }
    const { sameAsBefore } = await saveUserKey(db, keyCrypto, user.id, p, apiKey);
    return { provider: (await providerInfo(user.id)).find((x) => x.id === p)!, sameAsBefore };
  });

  app.delete('/api/ai/providers/:provider/key', async (req, reply) => {
    const user = requireUser(req);
    if (!(await deleteUserKey(db, user.id, provider(req)))) throw new HttpError(404, 'not_found', 'No saved key for this provider.');
    return reply.code(204).send();
  });

  /** Re-checks the key in use (the user's, else the workspace's). The result is data, not an HTTP error. */
  app.post('/api/ai/providers/:provider/test', async (req) => {
    const user = requireUser(req);
    const p = provider(req);
    const loaded = await keysOf(user.id);
    const resolved = ai.resolve(p, loaded.keys);
    if (!resolved) throw new HttpError(400, 'ai_not_connected', `${PROVIDER_NAMES[p]} isn't connected. Add an API key first.`);
    let check: { ok: boolean; message: string };
    try {
      await ai.testKey(p, resolved.key);
      check = { ok: true, message: `${PROVIDER_NAMES[p]} accepted the key.` };
      if (resolved.source === 'user') await markUserKey(db, user.id, p, 'ok');
    } catch (e) {
      if (!(e instanceof AiError)) throw e;
      check = { ok: e.code === 'rate_limit', message: e.code === 'rate_limit' ? `${PROVIDER_NAMES[p]} accepted the key (it is rate-limited right now).` : userMessage(e, p) };
      await flagIfRejected(user.id, p, loaded.keys, e.code);
    }
    return { provider: (await providerInfo(user.id)).find((x) => x.id === p)!, check };
  });

  // ---------------------------------------------------------------- settings and usage (M6, screen 12)

  app.get('/api/ai/settings', async (req) => ({ settings: await getAiSettings(db, requireUser(req).id) }));

  app.put('/api/ai/settings', async (req) => {
    const user = requireUser(req);
    const body: AiSettings = parseBody(settingsBody, req);
    await saveAiSettings(db, user.id, body);
    return { settings: await getAiSettings(db, user.id) };
  });

  app.get('/api/ai/usage', async (req) => ({
    usage: await getAiUsage(db, requireUser(req).id, { max: config.AI_MAX_REQUESTS_PER_WINDOW, windowMinutes: config.AI_RATE_WINDOW_MINUTES }),
  }));

}
