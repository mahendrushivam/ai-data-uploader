/** Google Gemini through its native API (generateContent with a JSON responseSchema). */
import { AiError, classifyError } from '../errors.js';
import type { ListedModel } from '../catalog.js';
import type { Exchange } from '../http.js';
import { NOT_CHAT, okBody, type GenerateResult, type ProviderAdapter } from './adapter.js';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Gemini's responseSchema is an OpenAPI 3 subset: upper-case types, `nullable` instead of ["T", "null"], no
 * `additionalProperties`. Converts the shared (OpenAI-style) wire schema; `propertyOrdering` keeps fields in order.
 */
export function toGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGeminiSchema);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'additionalProperties') continue;
    if (k === 'type') {
      const types = ([] as string[]).concat(v as string | string[]);
      const real = types.filter((t) => t !== 'null');
      out.type = real[0].toUpperCase();
      if (real.length !== types.length) out.nullable = true;
    } else if (k === 'enum') {
      out.enum = (v as unknown[]).filter((x) => x !== null);
    } else if (k === 'properties') {
      out.properties = Object.fromEntries(Object.entries(v as object).map(([p, s]) => [p, toGeminiSchema(s)]));
      out.propertyOrdering = Object.keys(v as object);
    } else {
      out[k] = toGeminiSchema(v);
    }
  }
  return out;
}

type GeminiModel = { name: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] };
type GeminiAnswer = {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
};

const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION']);
const MAX_PAGES = 5;

export function geminiAdapter(baseUrl = GEMINI_BASE_URL): ProviderAdapter {
  const headers = (key: string) => ({ 'x-goog-api-key': key });
  const fail = (ex: Exchange) => classifyError('gemini', ex.response.status, ex.response.headers, ex.response.body);

  return {
    id: 'gemini',
    baseUrl,

    async listModels(http, key) {
      const all: GeminiModel[] = [];
      let pageToken = '';
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = `${baseUrl}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        const ex = await http({ provider: 'gemini', name: 'models', method: 'GET', url, headers: headers(key) });
        if (!okBody(ex.response.status)) throw fail(ex);
        const body = ex.response.body as { models?: GeminiModel[]; nextPageToken?: string };
        all.push(...(body.models ?? []));
        pageToken = body.nextPageToken ?? '';
        if (!pageToken) break;
      }
      const listed: ListedModel[] = all
        .filter((m) => !NOT_CHAT.test(m.name))
        .map((m) => ({
          id: m.name.replace(/^models\//, ''),
          label: m.displayName,
          contextWindow: m.inputTokenLimit ?? null,
          outputMode: m.supportedGenerationMethods?.includes('generateContent') ? 'json_schema' : null,
        }));
      return { listed, total: all.length };
    },

    async testKey(http, key) {
      const ex = await http({ provider: 'gemini', name: 'key-check', method: 'GET', url: `${baseUrl}/models?pageSize=1`, headers: headers(key) });
      if (!okBody(ex.response.status)) throw fail(ex);
    },

    async generateOnce(http, key, req): Promise<GenerateResult> {
      const mode = req.outputMode === 'json_schema' ? 'json_schema' : 'json_object'; // Gemini has no tools mode here
      const ex = await http({
        provider: 'gemini',
        name: req.name ?? 'generate',
        method: 'POST',
        url: `${baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`,
        headers: headers(key),
        signal: req.signal,
        body: {
          systemInstruction: { parts: [{ text: req.system(mode) }] },
          contents: [{ role: 'user', parts: [{ text: req.user }] }],
          generationConfig: {
            maxOutputTokens: req.maxOutputTokens,
            responseMimeType: 'application/json',
            ...(mode === 'json_schema' ? { responseSchema: toGeminiSchema(req.schema) } : {}),
            ...(req.temperature === null ? {} : { temperature: req.temperature }),
          },
        },
      });
      if (!okBody(ex.response.status)) throw fail(ex);

      const g = ex.response.body as GeminiAnswer;
      if (g.promptFeedback?.blockReason) throw new AiError('filtered', `Blocked: ${g.promptFeedback.blockReason}`, { provider: 'gemini', status: 200 });
      const c = g.candidates?.[0];
      const finish = c?.finishReason ?? null;
      if (finish && BLOCKED.has(finish)) throw new AiError('filtered', `Blocked: ${finish}`, { provider: 'gemini', status: 200 });
      const text = (c?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
      const truncated = finish === 'MAX_TOKENS';
      if (!text && !truncated) throw new AiError('unexpected', 'The answer was empty.', { provider: 'gemini', status: 200 });
      const u = g.usageMetadata;
      return {
        text,
        outputMode: mode,
        finish,
        truncated,
        // thinking tokens are billed as output
        usage: { input: u?.promptTokenCount ?? null, output: u ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : null },
        ms: ex.ms,
        fellBack: false,
      };
    },
  };
}
