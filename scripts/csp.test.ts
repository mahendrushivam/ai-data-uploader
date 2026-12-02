import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Security review (AI plan M7): the browser never talks to an AI provider. Every call goes through the DataDesk
 * API, so the nginx Content-Security-Policy keeps `connect-src 'self'` and names no provider.
 */
describe('nginx Content-Security-Policy', () => {
  const conf = readFileSync(new URL('../docker/nginx.conf', import.meta.url), 'utf8');
  const policies = [...conf.matchAll(/Content-Security-Policy "([^"]+)"/g)].map((m) => m[1]);

  it('is set, and the browser may only connect to DataDesk itself', () => {
    expect(policies.length).toBeGreaterThan(0);
    for (const p of policies) expect(p).toMatch(/connect-src 'self';/);
  });

  it('names none of the AI providers', () => {
    for (const p of policies) for (const host of ['googleapis.com', 'groq.com', 'openrouter.ai']) expect(p).not.toContain(host);
  });
});
