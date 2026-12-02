/**
 * A local stand-in for Gemini, Groq and OpenRouter, serving the synthetic fixtures in fixtures/ai/providers/.
 * Used by `npm run ai:smoke -- --mock` and the smoke test. It answers each smoke case with that case's
 * mockAnswer, and reproduces the error shapes (bad key, unknown model, rate limit, json_schema refused).
 * It does NOT prove anything about the real providers: that is what the manual real-key run is for.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FIXTURES, type SmokeCase } from './cases';
import { PROBE_INVALID_KEY, PROBE_RATE_LIMIT_MODEL, PROBE_UNKNOWN_MODEL, PROVIDERS, type ProviderId } from './providers';

interface Fixture {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export const fixture = (provider: ProviderId, name: string): Fixture =>
  (JSON.parse(readFileSync(new URL(`providers/${provider}/${name}.json`, FIXTURES), 'utf8')) as { response: Fixture }).response;

/** Mock keys: anything except the invalid-key probe is accepted. */
export const MOCK_KEYS: Record<ProviderId, string> = { gemini: 'mock-gemini-key', groq: 'mock-groq-key', openrouter: 'sk-or-v1-mock' };

/** Assumption under test (fixtures/ai/providers/groq/error-json-schema-unsupported.json). */
const GROQ_NO_JSON_SCHEMA = new Set(['llama-3.3-70b-versatile']);

export interface ReceivedRequest {
  provider: ProviderId;
  method: string;
  path: string;
  body: unknown;
}

export interface MockProviders {
  baseUrls: Record<ProviderId, string>;
  received: ReceivedRequest[];
  close(): Promise<void>;
}

export async function startMockProviders(cases: Pick<SmokeCase, 'prompt' | 'mockAnswer' | 'mockRepairAnswer'>[]): Promise<MockProviders> {
  const received: ReceivedRequest[] = [];
  const answerFor = (userText: string) => {
    const c = cases.find((x) => userText.includes(`Request: ${x.prompt}`));
    if (!c) return { reply: 'I can only change this template.', changes: [], warnings: [] };
    // The repair request repeats the original one and adds the previous answer.
    return userText.includes('<previous_answer>') && c.mockRepairAnswer !== undefined ? c.mockRepairAnswer : c.mockAnswer;
  };

  const server = createServer(async (req, res) => {
    const [, provider, ...rest] = (req.url ?? '').split('?')[0].split('/');
    const path = `/${rest.join('/')}`;
    const body = await readJson(req);
    if (!PROVIDERS.includes(provider as ProviderId)) return send(res, { status: 404, headers: {}, body: { error: { message: 'unknown provider' } } });
    const p = provider as ProviderId;
    received.push({ provider: p, method: req.method ?? 'GET', path, body });

    const key = p === 'gemini' ? header(req, 'x-goog-api-key') : header(req, 'authorization').replace(/^Bearer /, '');
    const publicRoute = p === 'openrouter' && path === '/models'; // OpenRouter's model list needs no key
    if (!publicRoute && (!key || key === PROBE_INVALID_KEY)) return send(res, fixture(p, 'error-invalid-key'));

    if (req.method === 'GET' && path === '/models') return send(res, fixture(p, 'models'));
    if (req.method === 'GET' && path === '/key' && p === 'openrouter') return send(res, fixture(p, 'key'));

    const geminiModel = p === 'gemini' ? /^\/models\/([^/:]+):generateContent$/.exec(path)?.[1] : undefined;
    const isChat = req.method === 'POST' && (geminiModel !== undefined || path === '/chat/completions');
    if (!isChat) return send(res, { status: 404, headers: {}, body: { error: { message: `No mock for ${req.method} ${path}` } } });

    const b = (body ?? {}) as {
      model?: string;
      messages?: { role: string; content: string }[];
      response_format?: { type?: string };
      tools?: unknown[];
      contents?: { parts: { text: string }[] }[];
    };
    const model = geminiModel ? decodeURIComponent(geminiModel) : (b.model ?? '');
    if (model === PROBE_UNKNOWN_MODEL) return send(res, fixture(p, 'error-model-not-found'));
    if (model === PROBE_RATE_LIMIT_MODEL) return send(res, fixture(p, 'error-rate-limit'));
    if (p === 'groq' && b.response_format?.type === 'json_schema' && GROQ_NO_JSON_SCHEMA.has(model)) {
      return send(res, fixture(p, 'error-json-schema-unsupported'));
    }
    // Assumption under test (openrouter/models.json): Claude lists tools but not response_format.
    if (p === 'openrouter' && model.startsWith('anthropic/') && b.response_format) {
      return send(res, { status: 400, headers: {}, body: { error: { code: 400, message: `${model} does not support response_format` } } });
    }

    const userText = p === 'gemini' ? (b.contents?.at(-1)?.parts.map((x) => x.text).join('') ?? '') : (b.messages?.filter((m) => m.role === 'user').at(-1)?.content ?? '');
    const scripted = answerFor(userText);
    const answer = typeof scripted === 'string' ? scripted : JSON.stringify(scripted);
    const ok = structuredClone(fixture(p, p === 'gemini' ? 'generate-success' : b.tools ? 'chat-tools-success' : 'chat-success'));
    if (p === 'gemini') {
      const g = ok.body as { candidates: { content: { parts: { text: string }[] } }[]; modelVersion: string };
      g.candidates[0].content.parts[0].text = answer;
      g.modelVersion = model;
    } else if (b.tools) {
      const o = ok.body as { choices: { message: { tool_calls: { function: { arguments: string } }[] } }[]; model: string };
      o.choices[0].message.tool_calls[0].function.arguments = answer;
      o.model = model;
    } else {
      const o = ok.body as { choices: { message: { content: string } }[]; model: string };
      o.choices[0].message.content = answer;
      o.model = model;
    }
    return send(res, ok);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  return {
    baseUrls: { gemini: `${base}/gemini`, groq: `${base}/groq`, openrouter: `${base}/openrouter` },
    received,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

const header = (req: IncomingMessage, name: string) => String(req.headers[name] ?? '');

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function send(res: ServerResponse, f: Fixture) {
  res.writeHead(f.status, { 'content-type': 'application/json', ...f.headers });
  res.end(JSON.stringify(f.body));
}
