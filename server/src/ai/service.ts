/**
 * The AI service: which providers a user can use, their curated model lists (cached), generation, and key checks.
 * Keys are resolved per user: the user's own key (M6) ▸ the workspace key from the environment ▸ not connected.
 */
import { createHash } from 'node:crypto';
import type { AiModelGroup, AiProviderId, AiProviderStatus } from '@datadesk/shared/api';
import type { Config } from '../config.js';
import { curate, isAllowed, missingCurated, parseAllowList, temperatureFor, type ListedModel } from './catalog.js';
import { AiError, userMessage } from './errors.js';
import { createFakeFetch, FAKE_KEYS, fakeAssistant } from './fake.js';
import { createAiHttp, type AiHttpOptions } from './http.js';
import { generate, type GenerateRequest, type GenerateResult, type ProviderAdapter } from './providers/adapter.js';
import { geminiAdapter } from './providers/gemini.js';
import { groqAdapter, openRouterAdapter } from './providers/openaiCompatible.js';

export const AI_PROVIDERS: readonly AiProviderId[] = ['gemini', 'groq', 'openrouter'];
export const PROVIDER_NAMES: Record<AiProviderId, string> = { gemini: 'Gemini', groq: 'Groq', openrouter: 'OpenRouter' };

/** The subset of a pino/Fastify logger the service uses. */
export interface AiLog {
  warn(obj: object, msg: string): void;
}

/** A user's saved key for one provider, decrypted (null if it can no longer be decrypted). */
export interface UserKey {
  key: string | null;
  fingerprint: Buffer;
  status: 'ok' | 'needs_attention';
}
export type UserKeys = Partial<Record<AiProviderId, UserKey>>;

/** The key a request will use, and where it came from (recorded in ai_requests). */
export interface ResolvedKey {
  key: string;
  source: 'user' | 'workspace';
  fingerprint: Buffer | null;
}

export interface AiServiceDeps {
  config: Pick<
    Config,
    'GEMINI_API_KEY' | 'GROQ_API_KEY' | 'OPENROUTER_API_KEY' | 'AI_REQUEST_TIMEOUT_MS' | 'AI_MAX_OUTPUT_TOKENS' | 'AI_MODELS_CACHE_SECONDS' | 'AI_ALLOWED_MODELS' | 'AI_FAKE'
  >;
  log: AiLog;
  fetch?: typeof fetch;
  now?: () => number;
  retryDelayMs?: number;
  onExchange?: AiHttpOptions['onExchange'];
  adapters?: Record<AiProviderId, ProviderAdapter>;
}

export type AssistRequest = Omit<GenerateRequest, 'model' | 'outputMode' | 'temperature' | 'maxOutputTokens'>;

export interface AiService {
  resolve(provider: AiProviderId, userKeys?: UserKeys): ResolvedKey | null;
  hasWorkspaceKey(provider: AiProviderId): boolean;
  statuses(userKeys?: UserKeys): AiProviderStatus[];
  models(userKeys?: UserKeys, opts?: { refresh?: boolean }): Promise<AiModelGroup[]>;
  generate(provider: AiProviderId, model: string, req: AssistRequest, userKeys?: UserKeys): Promise<GenerateResult>;
  /** the cheapest call that proves a key works (throws AiError) */
  testKey(provider: AiProviderId, key: string): Promise<void>;
}

/** A failed list is retried after this long, even though good lists are cached for AI_MODELS_CACHE_SECONDS. */
const ERROR_CACHE_MS = 30_000;
/** "↻ refresh" can't hit the provider more often than this. */
const MIN_REFRESH_MS = 30_000;
/** Lists are cached per provider and key; beyond this many the oldest are dropped. */
const MAX_CACHED_LISTS = 500;

type ListOutcome = { at: number; listed: ListedModel[] } | { at: number; error: AiError };

export function createAiService(deps: AiServiceDeps): AiService {
  const { config, log } = deps;
  const now = deps.now ?? Date.now;
  const fake = config.AI_FAKE;
  const http = createAiHttp({
    fetch: fake ? createFakeFetch(fakeAssistant) : deps.fetch,
    timeoutMs: config.AI_REQUEST_TIMEOUT_MS,
    retryDelayMs: deps.retryDelayMs,
    onExchange: deps.onExchange,
  });
  const adapters = deps.adapters ?? { gemini: geminiAdapter(), groq: groqAdapter(), openrouter: openRouterAdapter() };
  const allow = parseAllowList(config.AI_ALLOWED_MODELS);
  const envKeys: Record<AiProviderId, string | undefined> = {
    gemini: config.GEMINI_API_KEY,
    groq: config.GROQ_API_KEY,
    openrouter: config.OPENROUTER_API_KEY,
  };
  // In fake mode every provider has a (fake) workspace key, and real env keys are never used.
  const workspaceKey = (p: AiProviderId) => (fake ? FAKE_KEYS[p] : envKeys[p]);
  const hash = (key: string) => createHash('sha256').update(key).digest('hex');

  const resolve = (p: AiProviderId, userKeys: UserKeys = {}): ResolvedKey | null => {
    const u = userKeys[p];
    if (u?.key) return { key: u.key, source: 'user', fingerprint: u.fingerprint };
    const w = workspaceKey(p);
    return w ? { key: w, source: 'workspace', fingerprint: null } : null;
  };

  const cache = new Map<string, ListOutcome>();
  const inFlight = new Map<string, Promise<ListOutcome>>();
  const cacheKey = (p: AiProviderId, key: string) => `${p}:${hash(key)}`;

  /** Removes every key this request could have used from text that is about to be logged. */
  const scrub = (text: string, extra?: string) =>
    [...Object.values(envKeys), extra].reduce<string>((t, k) => (k ? t.split(k).join('<REDACTED>') : t), text);
  const report = (provider: AiProviderId, e: AiError, during: string, key?: string) =>
    log.warn({ provider, during, code: e.code, status: e.status, retryAfterS: e.retryAfterS, detail: scrub(e.message, key) }, 'AI provider error');

  const state = (p: AiProviderId, userKeys: UserKeys = {}): AiProviderStatus['state'] => {
    const r = resolve(p, userKeys);
    if (!r) return userKeys[p] ? 'needs_attention' : 'not_connected'; // a saved key that can't be read any more
    const c = cache.get(cacheKey(p, r.key));
    const rejected = c && 'error' in c && c.error.code === 'auth';
    if (r.source === 'user') return rejected || userKeys[p]?.status === 'needs_attention' ? 'needs_attention' : 'user_key';
    return rejected ? 'needs_attention' : 'workspace_key';
  };

  async function fetchList(p: AiProviderId, key: string): Promise<ListOutcome> {
    try {
      const { listed } = await adapters[p].listModels(http, key);
      const missing = missingCurated(p, listed);
      if (missing.length) log.warn({ provider: p, missing }, 'Curated AI models are not offered by the provider (update server/src/ai/catalog.ts)');
      return { at: now(), listed };
    } catch (e) {
      if (!(e instanceof AiError)) throw e;
      report(p, e, 'models', key);
      return { at: now(), error: e };
    }
  }

  async function list(p: AiProviderId, key: string, refresh: boolean): Promise<ListOutcome> {
    const id = cacheKey(p, key);
    const c = cache.get(id);
    const age = c ? now() - c.at : Infinity;
    const ttl = c && 'error' in c ? ERROR_CACHE_MS : config.AI_MODELS_CACHE_SECONDS * 1000;
    if (c && age < ttl && !(refresh && age >= MIN_REFRESH_MS)) return c;
    let pending = inFlight.get(id);
    if (!pending) {
      pending = fetchList(p, key).finally(() => inFlight.delete(id));
      inFlight.set(id, pending);
    }
    const outcome = await pending;
    cache.delete(id); // re-insert so the Map's order is "least recently refreshed first"
    cache.set(id, outcome);
    if (cache.size > MAX_CACHED_LISTS) cache.delete(cache.keys().next().value!);
    return outcome;
  }

  return {
    resolve,
    hasWorkspaceKey: (p) => Boolean(workspaceKey(p)),
    statuses: (userKeys) => AI_PROVIDERS.map((id) => ({ id, name: PROVIDER_NAMES[id], state: state(id, userKeys) })),

    async models(userKeys = {}, { refresh = false } = {}) {
      return Promise.all(
        AI_PROVIDERS.map(async (id): Promise<AiModelGroup> => {
          const base = { id, name: PROVIDER_NAMES[id] };
          const r = resolve(id, userKeys);
          const empty = { models: [], recommended: null, hidden: { noStructuredOutput: 0, notAllowed: 0 } };
          if (!r) return { ...base, state: state(id, userKeys), ...empty, error: null, updatedAt: null };
          const outcome = await list(id, r.key, refresh);
          const updatedAt = new Date(outcome.at).toISOString();
          if ('error' in outcome) {
            const e = outcome.error;
            return { ...base, state: state(id, userKeys), ...empty, error: { code: e.code, message: userMessage(e, id), retryAfterS: e.retryAfterS }, updatedAt };
          }
          return { ...base, state: state(id, userKeys), ...curate(id, outcome.listed, allow), error: null, updatedAt };
        }),
      );
    },

    async generate(provider, model, req, userKeys = {}) {
      const r = resolve(provider, userKeys);
      if (!r) throw new AiError('not_connected', `${PROVIDER_NAMES[provider]} is not connected.`, { provider });
      if (!isAllowed(allow, provider, model)) throw new AiError('model_not_allowed', `${model} is not in AI_ALLOWED_MODELS.`, { provider });

      // The output mode comes from the model list (OpenRouter says per model; Gemini and Groq start with json_schema).
      const outcome = await list(provider, r.key, false);
      const listed = 'listed' in outcome ? outcome.listed.find((m) => m.id === model) : undefined;
      if ('listed' in outcome && (!listed || !listed.outputMode)) {
        throw new AiError(listed ? 'unsupported_format' : 'model_not_found', `${model} is not usable on ${PROVIDER_NAMES[provider]}.`, { provider });
      }
      try {
        return await generate(adapters[provider], http, r.key, {
          ...req,
          model,
          outputMode: listed?.outputMode ?? 'json_schema',
          temperature: temperatureFor(provider, model),
          maxOutputTokens: config.AI_MAX_OUTPUT_TOKENS,
        });
      } catch (e) {
        if (e instanceof AiError) report(provider, e, 'generate', r.key);
        throw e;
      }
    },

    async testKey(provider, key) {
      try {
        await adapters[provider].testKey(http, key);
      } catch (e) {
        if (e instanceof AiError) report(provider, e, 'key-check', key);
        throw e;
      }
      cache.delete(cacheKey(provider, key)); // a fresh list next time (e.g. after fixing a rejected key)
    },
  };
}
