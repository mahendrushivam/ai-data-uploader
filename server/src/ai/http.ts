/**
 * The only place that talks to AI providers over HTTP. `fetch` is injected so tests (and AI_FAKE) never touch
 * the network. Timeouts are not retried (the user already waited); 5xx and network failures are retried once;
 * 4xx never (plan §4.2).
 */
import type { AiProviderId } from '@datadesk/shared/api';
import { AiError } from './errors.js';

export interface Exchange {
  /** a short name for logs and recordings, e.g. "models" or "generate" */
  name: string;
  request: { method: 'GET' | 'POST'; url: string; body?: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
  ms: number;
  attempt: number;
}

export interface AiHttpOptions {
  fetch?: typeof fetch;
  timeoutMs: number;
  /** pause before the single retry (tests use 0) */
  retryDelayMs?: number;
  /** sees every exchange (used by `npm run ai:smoke -- --record`). Request headers, where keys travel, are not included. */
  onExchange?: (provider: AiProviderId, e: Exchange) => void;
}

export interface AiRequest {
  provider: AiProviderId;
  name: string;
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export type AiHttp = (req: AiRequest) => Promise<Exchange>;

const KEPT_HEADERS = /^(content-type|retry-after|x-ratelimit-.*|x-request-id)$/i;

export function createAiHttp({ fetch: fetchImpl = fetch, timeoutMs, retryDelayMs = 500, onExchange }: AiHttpOptions): AiHttp {
  const once = async (req: AiRequest, attempt: number): Promise<Exchange> => {
    const started = performance.now();
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(req.url, {
        method: req.method,
        headers: { accept: 'application/json', ...req.headers, ...(req.body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: req.signal ? AbortSignal.any([timeout, req.signal]) : timeout,
      });
    } catch (err) {
      const e = err as Error;
      if (req.signal?.aborted) throw new AiError('timeout', 'The request was cancelled.', { provider: req.provider });
      if (e.name === 'TimeoutError' || e.name === 'AbortError' || timeout.aborted) {
        throw new AiError('timeout', `No answer within ${timeoutMs / 1000} s.`, { provider: req.provider });
      }
      throw new AiError('network', `Could not reach the provider (${e.message}).`, { provider: req.provider });
    }
    const raw = await res.text();
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      /* keep the text (e.g. an HTML error page from a proxy) */
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (KEPT_HEADERS.test(k)) headers[k.toLowerCase()] = v;
    });
    const exchange: Exchange = {
      name: req.name,
      request: { method: req.method, url: req.url, ...(req.body === undefined ? {} : { body: req.body }) },
      response: { status: res.status, headers, body },
      ms: Math.round(performance.now() - started),
      attempt,
    };
    onExchange?.(req.provider, exchange);
    return exchange;
  };

  return async (req) => {
    try {
      const first = await once(req, 1);
      if (first.response.status < 500) return first;
    } catch (e) {
      if (!(e instanceof AiError) || e.code !== 'network') throw e;
    }
    if (retryDelayMs) await new Promise((r) => setTimeout(r, retryDelayMs));
    return once(req, 2);
  };
}
