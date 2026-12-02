/**
 * Provider errors → one of a few codes the UI can explain (plan §4.2, mockup screen 17).
 * First drafted and checked against the mocked responses in the M0 smoke test.
 */
import type { AiErrorCode, AiProviderId } from '@datadesk/shared/api';

export class AiError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    readonly details: { provider?: AiProviderId; status?: number | null; retryAfterS?: number | null } = {},
  ) {
    super(message);
    this.name = 'AiError';
  }
  get status() {
    return this.details.status ?? null;
  }
  get retryAfterS() {
    return this.details.retryAfterS ?? null;
  }
}

type ErrorBody = { error?: { message?: string; status?: string; details?: { reason?: string; retryDelay?: string }[] } };

/** Provider HTTP error response → AiError. The message is the provider's own (for logs), capped at 300 characters. */
export function classifyError(provider: AiProviderId, status: number, headers: Record<string, string>, body: unknown): AiError {
  const err = (body as ErrorBody | null)?.error;
  const raw = err?.message ?? (typeof body === 'string' && body ? body : `HTTP ${status}`);
  const message = raw.slice(0, 300);
  const details = err?.details ?? [];
  const make = (code: AiErrorCode, retryAfterS: number | null = null) => new AiError(code, message, { provider, status, retryAfterS });

  if (status === 401 || status === 403) return make('auth');
  // Gemini answers a bad key with 400 INVALID_ARGUMENT + ErrorInfo reason API_KEY_INVALID.
  if (provider === 'gemini' && status === 400 && details.some((d) => d.reason === 'API_KEY_INVALID')) return make('auth');
  if (status === 402) return make('no_credits');
  if (status === 429) return make('rate_limit', retryAfter(headers, details));
  if (status === 404) return make('model_not_found');
  if (status === 400 && /not a valid model/i.test(message)) return make('model_not_found');
  if (status === 400 && /response[_ ]format|json_schema|response_?schema|structured output/i.test(message)) return make('unsupported_format');
  if (status >= 400 && status < 500) return make('bad_request');
  if (status >= 500) return make('unavailable');
  return make('unexpected');
}

function retryAfter(headers: Record<string, string>, details: { retryDelay?: string }[]): number | null {
  const header = Number(headers['retry-after']);
  if (headers['retry-after'] !== undefined && Number.isFinite(header) && header >= 0) return Math.ceil(header);
  const delay = details.find((d) => d.retryDelay)?.retryDelay; // Gemini: "18s" or "1.5s"
  const secs = delay ? Number.parseFloat(delay) : NaN;
  return Number.isFinite(secs) ? Math.ceil(secs) : null;
}

const NAMES: Record<AiProviderId, string> = { gemini: 'Gemini', groq: 'Groq', openrouter: 'OpenRouter' };

/** What the user sees (never the raw provider text, which goes to the server log instead). */
export function userMessage(e: AiError, provider: AiProviderId): string {
  const name = NAMES[provider];
  switch (e.code) {
    case 'auth':
      return `${name} rejected the API key. It may have been revoked or mistyped.`;
    case 'no_credits':
      return `${name} says the account has run out of credit.`;
    case 'rate_limit':
      return e.retryAfterS !== null
        ? `${name} is limiting requests on this key. Try again in ${e.retryAfterS} s.`
        : `${name} is limiting requests on this key. Try again shortly.`;
    case 'model_not_found':
      return `${name} doesn't offer this model (any more). Choose another one.`;
    case 'unsupported_format':
      return `This ${name} model can't return the structured answers the assistant needs. Choose another one.`;
    case 'filtered':
      return `${name} blocked the answer with its safety filter. Try rephrasing the request.`;
    case 'timeout':
      return `${name} didn't answer in time. Try again, or choose a faster model.`;
    case 'network':
    case 'unavailable':
      return `${name} can't be reached right now. Try again in a moment.`;
    case 'not_connected':
      return `${name} isn't connected. Add an API key in Settings.`;
    case 'model_not_allowed':
      return `This model isn't enabled on this DataDesk server.`;
    default:
      return `${name} returned an unexpected answer. Try again.`;
  }
}
