import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createKeyCrypto, last4, parseSecret } from './keyCrypto.js';

const SECRET = randomBytes(32).toString('base64');
const alice = { userId: 'u-alice', provider: 'gemini' };
const KEY = 'AIzaSyExample-not-a-real-key-1234';

describe('keyCrypto (decision C1: encrypted to be usable, fingerprinted to be recognisable)', () => {
  const c = createKeyCrypto(SECRET);

  it('round-trips a key; the ciphertext does not contain it, and the IV is fresh every time', () => {
    const a = c.encrypt(KEY, alice);
    const b = c.encrypt(KEY, alice);
    expect(c.decrypt(a, alice)).toBe(KEY);
    expect(a.ciphertext.toString('utf8')).not.toContain(KEY);
    expect([a.iv.length, a.tag.length, a.version]).toEqual([12, 16, 1]);
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it('a ciphertext only decrypts for its own user and provider, with the same secret, untampered', () => {
    const e = c.encrypt(KEY, alice);
    expect(() => c.decrypt(e, { userId: 'u-bob', provider: 'gemini' })).toThrow();
    expect(() => c.decrypt(e, { userId: 'u-alice', provider: 'groq' })).toThrow();
    expect(() => createKeyCrypto(randomBytes(32).toString('base64')).decrypt(e, alice)).toThrow();
    const tampered = { ...e, ciphertext: Buffer.from(e.ciphertext) };
    tampered.ciphertext[0] ^= 1;
    expect(() => c.decrypt(tampered, alice)).toThrow();
    expect(() => c.decrypt({ ...e, version: 2 }, alice)).toThrow(/Unknown key version 2/);
  });

  it('fingerprints are stable per secret, differ between keys and between secrets, and reveal nothing', () => {
    const fp = c.fingerprint(KEY);
    expect(fp).toHaveLength(32);
    expect(c.fingerprint(KEY).equals(fp)).toBe(true);
    expect(c.fingerprint(`${KEY}x`).equals(fp)).toBe(false);
    expect(createKeyCrypto(randomBytes(32).toString('base64')).fingerprint(KEY).equals(fp)).toBe(false);
    expect(fp.toString('hex')).not.toContain(Buffer.from(KEY).toString('hex').slice(0, 16));
    expect(c.sameKey(KEY, fp)).toBe(true);
    expect(c.sameKey('other-key-0000', fp)).toBe(false);
    expect(c.sameKey(KEY, Buffer.alloc(3))).toBe(false);
  });

  it('only 32 base64 bytes are accepted as the secret', () => {
    expect(parseSecret(SECRET)).toHaveLength(32);
    for (const bad of ['', 'short', randomBytes(16).toString('base64'), `${SECRET}!`]) expect(() => parseSecret(bad), bad).toThrow(/32 random bytes/);
  });

  it('the UI sees at most the last 4 characters', () => {
    expect(last4(KEY)).toBe('1234');
    expect(last4(' abc ')).toBe('•abc');
  });
});
