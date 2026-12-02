import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = { DATABASE_URL: 'postgres://x@localhost/db' };

describe('config', () => {
  it('session cookie is Secure by default in production, not in development', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'production' }).COOKIE_SECURE).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).COOKIE_SECURE).toBe(false);
  });
  it('COOKIE_SECURE=false really means false (not coerced to true)', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'false' }).COOKIE_SECURE).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
  });
  it('agreed limits are the defaults', () => {
    const c = loadConfig(base);
    expect([c.MAX_FILE_BYTES, c.MAX_ROWS, c.SESSION_TTL_DAYS, c.LOGIN_MAX_FAILURES_PER_EMAIL]).toEqual([5242880, 20000, 14, 5]);
  });
  it('AI: off by default, with the agreed limits; empty keys count as not set', () => {
    const c = loadConfig({ ...base, GEMINI_API_KEY: '  ', GROQ_API_KEY: ' gsk_x ' });
    expect([c.AI_ENABLED, c.AI_FAKE, c.AI_REQUEST_TIMEOUT_MS, c.AI_MAX_OUTPUT_TOKENS, c.AI_MODELS_CACHE_SECONDS]).toEqual([false, false, 45000, 8192, 600]);
    expect([c.AI_MAX_REQUESTS_PER_WINDOW, c.AI_RATE_WINDOW_MINUTES]).toEqual([60, 30]); // decision C4
    expect([c.GEMINI_API_KEY, c.GROQ_API_KEY, c.OPENROUTER_API_KEY]).toEqual([undefined, 'gsk_x', undefined]);
  });
  it('AI: fake providers are refused in production, and a malformed allowlist is explained', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AI_FAKE: 'true' })).toThrow(/AI_FAKE: AI_FAKE must not be used in production/);
    expect(loadConfig({ ...base, AI_FAKE: 'true' }).AI_FAKE).toBe(true);
    expect(() => loadConfig({ ...base, AI_ALLOWED_MODELS: 'bard:x' })).toThrow(/AI_ALLOWED_MODELS: "bard:x" should look like provider:model-pattern/);
    expect(loadConfig({ ...base, AI_ALLOWED_MODELS: 'gemini:gemini-3.5-*' }).AI_ALLOWED_MODELS).toBe('gemini:gemini-3.5-*');
  });
  it('explains what is wrong', () => {
    expect(() => loadConfig({ COOKIE_SECURE: 'yes' })).toThrow(/DATABASE_URL: Required.*COOKIE_SECURE/);
  });
});
