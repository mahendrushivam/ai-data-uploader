/**
 * Groq and OpenRouter through their OpenAI-compatible chat-completions APIs: one adapter, two configurations.
 * JSON comes back through response_format (json_schema or json_object) or, for models that only support tools
 * (e.g. Claude on OpenRouter), through a forced call of one function whose parameters are the wire schema.
 */
import type { AiOutputMode, AiProviderId } from '@datadesk/shared/api';
import { TOOL_NAME } from '@datadesk/shared/aiWire';
import { AiError, classifyError } from '../errors.js';
import type { ListedModel } from '../catalog.js';
import type { Exchange } from '../http.js';
import { NOT_CHAT, okBody, type GenerateResult, type ProviderAdapter } from './adapter.js';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/** Name of the function a tools-mode model must call (shared with the prompt). */
export { TOOL_NAME };

type RawModel = { id: string; name?: string; active?: boolean; context_window?: number; context_length?: number; supported_parameters?: string[] };
type ChatAnswer = {
  choices?: {
    message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string | object } }[] };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { code?: number | string; message?: string };
};

interface Flavour {
  id: Extract<AiProviderId, 'groq' | 'openrouter'>;
  baseUrl: string;
  extraHeaders: Record<string, string>;
  /** how a listed model returns JSON; null = it can't (hidden) */
  outputMode(m: RawModel): AiOutputMode | null;
  /** cheapest authenticated call */
  keyCheckPath: string;
}

/** Groq's list has no capability field: ask for json_schema and fall back to json_object if refused. */
export const groqAdapter = (baseUrl = GROQ_BASE_URL) =>
  openAiCompatibleAdapter({ id: 'groq', baseUrl, extraHeaders: {}, outputMode: () => 'json_schema', keyCheckPath: '/models' });

/** OpenRouter lists each model's supported_parameters, so the best available mode is known up front. */
export const openRouterAdapter = (baseUrl = OPENROUTER_BASE_URL) =>
  openAiCompatibleAdapter({
    id: 'openrouter',
    baseUrl,
    // Optional attribution headers (they show DataDesk in the user's OpenRouter activity).
    extraHeaders: { 'http-referer': 'https://github.com/datadesk', 'x-title': 'DataDesk' },
    outputMode: (m) => {
      const p = m.supported_parameters ?? [];
      if (p.includes('structured_outputs')) return 'json_schema';
      if (p.includes('response_format')) return 'json_object';
      if (p.includes('tools')) return 'tools';
      return null;
    },
    keyCheckPath: '/key', // costs nothing; GET /models doesn't need a key at all
  });

function openAiCompatibleAdapter(f: Flavour): ProviderAdapter {
  const headers = (key: string) => ({ authorization: `Bearer ${key}`, ...f.extraHeaders });
  const fail = (ex: Exchange) => classifyError(f.id, ex.response.status, ex.response.headers, ex.response.body);

  return {
    id: f.id,
    baseUrl: f.baseUrl,

    async listModels(http, key) {
      const ex = await http({ provider: f.id, name: 'models', method: 'GET', url: `${f.baseUrl}/models`, headers: headers(key) });
      if (!okBody(ex.response.status)) throw fail(ex);
      const all = (ex.response.body as { data?: RawModel[] }).data ?? [];
      const listed: ListedModel[] = all
        .filter((m) => m.active !== false && !NOT_CHAT.test(m.id))
        .map((m) => ({ id: m.id, label: m.name, contextWindow: m.context_window ?? m.context_length ?? null, outputMode: f.outputMode(m) }));
      return { listed, total: all.length };
    },

    async testKey(http, key) {
      const ex = await http({ provider: f.id, name: 'key-check', method: 'GET', url: `${f.baseUrl}${f.keyCheckPath}`, headers: headers(key) });
      if (!okBody(ex.response.status)) throw fail(ex);
    },

    async generateOnce(http, key, req): Promise<GenerateResult> {
      const mode = req.outputMode;
      const format =
        mode === 'tools'
          ? {
              tools: [{ type: 'function', function: { name: TOOL_NAME, description: 'Return the reply, the template changes and any warnings.', parameters: req.schema } }],
              tool_choice: { type: 'function', function: { name: TOOL_NAME } },
            }
          : {
              response_format:
                mode === 'json_schema'
                  ? { type: 'json_schema', json_schema: { name: 'template_changes', strict: true, schema: req.schema } }
                  : { type: 'json_object' },
            };
      const ex = await http({
        provider: f.id,
        name: req.name ?? 'generate',
        method: 'POST',
        url: `${f.baseUrl}/chat/completions`,
        headers: headers(key),
        signal: req.signal,
        body: {
          model: req.model,
          max_tokens: req.maxOutputTokens,
          ...(req.temperature === null ? {} : { temperature: req.temperature }),
          messages: [
            { role: 'system', content: req.system(mode) },
            { role: 'user', content: req.user },
          ],
          ...format,
        },
      });
      if (!okBody(ex.response.status)) throw fail(ex);
      const body = ex.response.body as ChatAnswer;
      // OpenRouter can report an upstream failure with HTTP 200 and an error object instead of choices.
      if (body?.error && !body.choices?.length) {
        const status = Number(body.error.code);
        throw classifyError(f.id, Number.isInteger(status) && status >= 400 ? status : 502, {}, { error: { message: body.error.message } });
      }
      const choice = body?.choices?.[0];
      const finish = choice?.finish_reason ?? null;
      if (finish === 'content_filter') throw new AiError('filtered', 'Blocked by the content filter.', { provider: f.id, status: 200 });
      const call = choice?.message?.tool_calls?.find((t) => t.function?.name === TOOL_NAME) ?? choice?.message?.tool_calls?.[0];
      const args = call?.function?.arguments;
      const text = args !== undefined ? (typeof args === 'string' ? args : JSON.stringify(args)) : (choice?.message?.content ?? '');
      const truncated = finish === 'length';
      if (!text && !truncated) throw new AiError('unexpected', 'The answer was empty.', { provider: f.id, status: 200 });
      return {
        text,
        outputMode: mode,
        finish,
        truncated,
        usage: { input: body.usage?.prompt_tokens ?? null, output: body.usage?.completion_tokens ?? null },
        ms: ex.ms,
        fellBack: false,
      };
    },
  };
}
