/**
 * The smoke test drives the server's real provider adapters (server/src/ai/), so the manual real-key run checks
 * the code that ships. This file only adds what the smoke test needs around them.
 */
import type { AiProviderId } from '@datadesk/shared/api';
import { CATALOG } from '../../server/src/ai/catalog.js';
import type { ProviderAdapter } from '../../server/src/ai/providers/adapter.js';
import { GEMINI_BASE_URL, geminiAdapter } from '../../server/src/ai/providers/gemini.js';
import { GROQ_BASE_URL, OPENROUTER_BASE_URL, groqAdapter, openRouterAdapter } from '../../server/src/ai/providers/openaiCompatible.js';
import { AI_PROVIDERS, PROVIDER_NAMES } from '../../server/src/ai/service.js';

export type ProviderId = AiProviderId;
export const PROVIDERS = AI_PROVIDERS;
export { PROVIDER_NAMES };

/** Fixed in code (plan §7: no user-supplied endpoints). The mock run swaps these for a local server. */
export const REAL_BASE_URLS: Record<ProviderId, string> = { gemini: GEMINI_BASE_URL, groq: GROQ_BASE_URL, openrouter: OPENROUTER_BASE_URL };
export const KEY_ENV: Record<ProviderId, string> = { gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', openrouter: 'OPENROUTER_API_KEY' };

/** The curated "recommended" model of each provider (server/src/ai/catalog.ts). Override with --model. */
export const DEFAULT_MODELS = Object.fromEntries(
  PROVIDERS.map((p) => [p, CATALOG[p].find((e) => e.tags.includes('recommended'))!.id]),
) as Record<ProviderId, string>;

export const adapterFor = (p: ProviderId, baseUrl: string): ProviderAdapter =>
  p === 'gemini' ? geminiAdapter(baseUrl) : p === 'groq' ? groqAdapter(baseUrl) : openRouterAdapter(baseUrl);

export const PROBE_INVALID_KEY = 'datadesk-invalid-key-probe';
export const PROBE_UNKNOWN_MODEL = 'datadesk-probe-no-such-model';
/** Only the mock answers this with a 429; real providers can't be made to rate-limit safely. */
export const PROBE_RATE_LIMIT_MODEL = 'datadesk-probe-rate-limit';
