/** What every provider adapter offers (plan §4.2). Adapters throw AiError for every failure. */
import type { AiOutputMode, AiProviderId } from '@datadesk/shared/api';
import { AiError } from '../errors.js';
import type { ListedModel } from '../catalog.js';
import type { AiHttp } from '../http.js';

export interface GenerateRequest {
  model: string;
  /** system prompt for the output mode actually used (json_object mode spells the schema out in the prompt) */
  system: (mode: AiOutputMode) => string;
  user: string;
  /** JSON Schema of the answer (the shared wire schema) */
  schema: Record<string, unknown>;
  outputMode: AiOutputMode;
  /** null = don't send a temperature (provider default) */
  temperature: number | null;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** name for logs and recordings (default "generate") */
  name?: string;
}

export interface GenerateResult {
  /** the model's JSON answer as text (tool-call arguments in tools mode) */
  text: string;
  outputMode: AiOutputMode;
  /** the provider's finish reason, as given */
  finish: string | null;
  /** the answer hit the output-token limit (so its JSON is probably cut off) */
  truncated: boolean;
  usage: { input: number | null; output: number | null };
  ms: number;
  /** json_schema was refused and json_object was used instead */
  fellBack: boolean;
}

export interface ProviderAdapter {
  id: AiProviderId;
  baseUrl: string;
  /** models the key can use, with how each returns JSON; `total` counts everything the provider listed */
  listModels(http: AiHttp, key: string): Promise<{ listed: ListedModel[]; total: number }>;
  /** cheapest call that proves the key works */
  testKey(http: AiHttp, key: string): Promise<void>;
  generateOnce(http: AiHttp, key: string, req: GenerateRequest): Promise<GenerateResult>;
}

/** Not text-chat models (embeddings, speech, images, moderation…): never offered and not counted as hidden. */
export const NOT_CHAT = /whisper|tts|playai|embed|guard|distil|orpheus|moderation|imagen|-image|veo|aqa|native-audio|computer-use/i;

/** One request; if the model refuses json_schema, one more in json_object mode (seen on Groq in M0's mock). */
export async function generate(adapter: ProviderAdapter, http: AiHttp, key: string, req: GenerateRequest): Promise<GenerateResult> {
  try {
    return await adapter.generateOnce(http, key, req);
  } catch (e) {
    if (!(e instanceof AiError) || e.code !== 'unsupported_format' || req.outputMode !== 'json_schema') throw e;
    const retry = await adapter.generateOnce(http, key, { ...req, outputMode: 'json_object', name: `${req.name ?? 'generate'}-json_object` });
    return { ...retry, fellBack: true };
  }
}

/** A 2xx exchange or the classified error. */
export const okBody = (status: number) => status >= 200 && status < 300;
