/**
 * Curated model tags (plan §3 "Models", §0.2). The list shown to users is always the provider's LIVE list: a
 * curated model that the provider doesn't list is simply not shown, and models we haven't curated still appear
 * (untagged) if they can return structured output. Update this file when the recommendation changes.
 */
import type { AiModel, AiModelGroup, AiModelTag, AiOutputMode, AiProviderId } from '@datadesk/shared/api';

export interface CatalogEntry {
  id: string;
  label: string;
  tags: AiModelTag[];
  /**
   * Sampling temperature to send. `null` = don't send one (use the provider's default). Google's guidance for
   * Gemini 3 models is to keep the default, so the Gemini 3.x entries leave it out (to confirm in the real run).
   */
  temperature?: number | null;
}

/** Temperature for models without a curated setting: low, because answers must follow a strict format. */
export const DEFAULT_TEMPERATURE = 0.2;

export const CATALOG: Record<AiProviderId, CatalogEntry[]> = {
  // Chosen by the product owner (§0.2 C6).
  gemini: [
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', tags: ['recommended'], temperature: null },
    { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', tags: ['best_quality'], temperature: null },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', tags: ['lowest_cost'], temperature: null },
  ],
  // M0 candidate, unchanged; confirmed or replaced by the real-key run (§10 Q7).
  groq: [{ id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', tags: ['recommended'] }],
  // Chosen by the product owner (§0.2 C7). Used through a forced tool call if OpenRouter lists no response_format for it.
  openrouter: [{ id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4', tags: ['recommended'] }],
};

export const catalogEntry = (provider: AiProviderId, model: string) => CATALOG[provider].find((e) => e.id === model);

export const temperatureFor = (provider: AiProviderId, model: string): number | null => {
  const t = catalogEntry(provider, model)?.temperature;
  return t === undefined ? DEFAULT_TEMPERATURE : t;
};

/** A model as an adapter reports it. `outputMode: null` = it can't return structured output (hidden). */
export interface ListedModel {
  id: string;
  label?: string;
  contextWindow: number | null;
  outputMode: AiOutputMode | null;
}

// ---------------------------------------------------------------- AI_ALLOWED_MODELS

/** provider → patterns; `null` = everything is allowed (the variable is not set). */
export type AllowList = Map<AiProviderId, RegExp[]> | null;

const PROVIDER_IDS: readonly AiProviderId[] = ['gemini', 'groq', 'openrouter'];

/**
 * "gemini:gemini-3.5-*,groq:*,openrouter:anthropic/*" → allow list. `*` matches anything. A provider that isn't
 * mentioned is not allowed at all. Throws with a readable message on a malformed value (checked at start-up).
 */
export function parseAllowList(spec: string | undefined): AllowList {
  if (!spec?.trim()) return null;
  const allow = new Map<AiProviderId, RegExp[]>();
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    const provider = part.slice(0, i) as AiProviderId;
    const pattern = part.slice(i + 1).trim();
    if (i < 1 || !PROVIDER_IDS.includes(provider) || !pattern) {
      throw new Error(`"${part}" should look like provider:model-pattern, e.g. gemini:gemini-3.5-* (providers: ${PROVIDER_IDS.join(', ')})`);
    }
    const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    allow.set(provider, [...(allow.get(provider) ?? []), re]);
  }
  return allow;
}

export const isAllowed = (allow: AllowList, provider: AiProviderId, model: string) =>
  allow === null || (allow.get(provider) ?? []).some((re) => re.test(model));

// ---------------------------------------------------------------- live list → what the picker shows

export function curate(
  provider: AiProviderId,
  listed: ListedModel[],
  allow: AllowList,
): Pick<AiModelGroup, 'models' | 'recommended' | 'hidden'> {
  const hidden = { noStructuredOutput: 0, notAllowed: 0 };
  const offered: AiModel[] = [];
  for (const m of listed) {
    if (!m.outputMode) {
      hidden.noStructuredOutput++;
      continue;
    }
    if (!isAllowed(allow, provider, m.id)) {
      hidden.notAllowed++;
      continue;
    }
    const entry = catalogEntry(provider, m.id);
    offered.push({ id: m.id, label: entry?.label ?? m.label ?? m.id, contextWindow: m.contextWindow, outputMode: m.outputMode, tags: entry?.tags ?? [] });
  }
  const rank = (id: string) => {
    const i = CATALOG[provider].findIndex((e) => e.id === id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  offered.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
  const recommended = offered.find((m) => m.tags.includes('recommended'))?.id ?? offered[0]?.id ?? null;
  return { models: offered, recommended, hidden };
}

/** Curated models the provider didn't list (logged as a warning so the catalog gets updated). */
export const missingCurated = (provider: AiProviderId, listed: ListedModel[]) =>
  CATALOG[provider].filter((e) => !listed.some((m) => m.id === e.id)).map((e) => e.id);
