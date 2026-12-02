/**
 * Users' own API keys at rest (decision C1, plan §4.5): AES-256-GCM so the server can use the key, plus an
 * HMAC-SHA256 fingerprint that identifies it without revealing it. Both keys are derived (HKDF) from one server
 * secret, AI_KEYS_SECRET, which never goes into the database. The ciphertext is bound to its user and provider
 * (GCM additional data), so a ciphertext copied to another row can't be decrypted.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export interface EncryptedKey {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  version: number;
}

export interface KeyCrypto {
  encrypt(plain: string, owner: { userId: string; provider: string }): EncryptedKey;
  /** throws if the secret changed or the row was tampered with */
  decrypt(e: EncryptedKey, owner: { userId: string; provider: string }): string;
  fingerprint(plain: string): Buffer;
  sameKey(plain: string, fingerprint: Buffer): boolean;
}

/** Current key version (column ai_provider_keys.key_version); a future rotation adds version 2. */
export const KEY_VERSION = 1;

/** AI_KEYS_SECRET must be 32 random bytes, base64-encoded (e.g. `openssl rand -base64 32`). */
export function parseSecret(secret: string): Buffer {
  const bytes = Buffer.from(secret.trim(), 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== secret.trim()) {
    throw new Error('AI_KEYS_SECRET must be 32 random bytes in base64, e.g. the output of `openssl rand -base64 32`');
  }
  return bytes;
}

export function createKeyCrypto(secret: string): KeyCrypto {
  const master = parseSecret(secret);
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  const encKey = derive('datadesk ai provider key encryption v1');
  const macKey = derive('datadesk ai provider key fingerprint v1');
  const aad = (o: { userId: string; provider: string }) => Buffer.from(`${o.userId}:${o.provider}`);
  const fingerprint = (plain: string) => createHmac('sha256', macKey).update(plain, 'utf8').digest();

  return {
    encrypt(plain, owner) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', encKey, iv);
      cipher.setAAD(aad(owner));
      const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return { ciphertext, iv, tag: cipher.getAuthTag(), version: KEY_VERSION };
    },
    decrypt(e, owner) {
      if (e.version !== KEY_VERSION) throw new Error(`Unknown key version ${e.version}`);
      const decipher = createDecipheriv('aes-256-gcm', encKey, e.iv);
      decipher.setAAD(aad(owner));
      decipher.setAuthTag(e.tag);
      return Buffer.concat([decipher.update(e.ciphertext), decipher.final()]).toString('utf8');
    },
    fingerprint,
    sameKey: (plain, fp) => fp.length === 32 && timingSafeEqual(fingerprint(plain), fp),
  };
}

/** What the UI may show of a key: its last 4 characters. */
export const last4 = (plain: string) => plain.trim().slice(-4).padStart(4, '•');
