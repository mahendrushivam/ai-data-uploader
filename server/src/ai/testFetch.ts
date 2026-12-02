/**
 * Test helpers: a `fetch` stand-in that serves the provider fixtures in fixtures/ai/providers/ and records
 * every call. Not used by the app (the production bundle only contains what api.ts/worker.ts import).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { AiProviderId } from '@datadesk/shared/api';

export const FIXTURES = new URL('../../../fixtures/ai/', import.meta.url);

export interface FixtureResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export const fixture = (provider: AiProviderId, name: string): FixtureResponse =>
  (JSON.parse(readFileSync(new URL(`providers/${provider}/${name}.json`, FIXTURES), 'utf8')) as { response: FixtureResponse }).response;

export const toResponse = (f: FixtureResponse) =>
  new Response(typeof f.body === 'string' ? f.body : JSON.stringify(f.body), { status: f.status, headers: f.headers });

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** parsed request JSON (any: tests inspect arbitrary provider request shapes) */
  body: any;
}

/** A fetch that answers each call with the next item (a fixture name, a response, or an error to throw). */
export function scriptedFetch(provider: AiProviderId, script: (string | FixtureResponse | Error | ((c: Call) => FixtureResponse))[]) {
  const calls: Call[] = [];
  const queue = [...script];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const next = queue.shift();
    if (next === undefined) throw new Error(`scriptedFetch: unexpected call ${call.method} ${call.url}`);
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return toResponse(next(call));
    return toResponse(typeof next === 'string' ? fixture(provider, next) : next);
  };
  return { fetch: fetchImpl, calls, remaining: () => queue.length };
}

/** Real responses saved by `npm run ai:smoke -- --record` (empty until someone commits a recording). */
export function recordings(provider: AiProviderId): { name: string; response: FixtureResponse }[] {
  const dir = new URL(`providers/${provider}/recorded/`, FIXTURES);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ name: f.replace(/\.json$/, ''), response: JSON.parse(readFileSync(new URL(f, dir), 'utf8')).response as FixtureResponse }));
}
