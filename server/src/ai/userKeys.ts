/** Users' own API keys, AI settings and usage (M6, screen 12). Keys are only ever stored encrypted (keyCrypto.ts). */
import type { AiProviderId, AiSettings, AiUsage } from '@datadesk/shared/api';
import type { Db } from '../db.js';
import { KEY_VERSION, last4, type KeyCrypto } from './keyCrypto.js';
import type { AiLog, UserKeys } from './service.js';

interface KeyRow {
  provider: AiProviderId;
  key_ciphertext: Buffer;
  key_iv: Buffer;
  key_tag: Buffer;
  key_version: number;
  key_fingerprint: Buffer;
  key_last4: string;
  status: 'ok' | 'needs_attention';
  checked_at: Date | null;
}

export interface SavedKeyInfo {
  last4: string;
  status: 'ok' | 'needs_attention';
  checkedAt: string | null;
  /** the saved key can't be decrypted (AI_KEYS_SECRET changed): the user must save it again */
  unreadable: boolean;
}

/** The user's keys, decrypted for this request, plus what the UI may show about them. */
export async function loadUserKeys(db: Db, userId: string, crypto: KeyCrypto | null, log: AiLog): Promise<{ keys: UserKeys; info: Partial<Record<AiProviderId, SavedKeyInfo>> }> {
  const { rows } = await db.query<KeyRow>('SELECT * FROM ai_provider_keys WHERE user_id = $1', [userId]);
  const keys: UserKeys = {};
  const info: Partial<Record<AiProviderId, SavedKeyInfo>> = {};
  for (const r of rows) {
    let key: string | null = null;
    if (crypto) {
      try {
        key = crypto.decrypt({ ciphertext: r.key_ciphertext, iv: r.key_iv, tag: r.key_tag, version: r.key_version }, { userId, provider: r.provider });
      } catch {
        log.warn({ provider: r.provider }, "A saved AI key can't be decrypted (was AI_KEYS_SECRET changed?)");
      }
    }
    keys[r.provider] = { key, fingerprint: r.key_fingerprint, status: r.status };
    info[r.provider] = { last4: r.key_last4, status: key ? r.status : 'needs_attention', checkedAt: r.checked_at?.toISOString() ?? null, unreadable: key === null };
  }
  return { keys, info };
}

/** Stores (or replaces) a key that has just been checked. `sameAsBefore`: it's the key that was already saved. */
export async function saveUserKey(db: Db, crypto: KeyCrypto, userId: string, provider: AiProviderId, plain: string): Promise<{ sameAsBefore: boolean }> {
  const { rows } = await db.query<{ key_fingerprint: Buffer }>('SELECT key_fingerprint FROM ai_provider_keys WHERE user_id = $1 AND provider = $2', [userId, provider]);
  const sameAsBefore = rows.length === 1 && crypto.sameKey(plain, rows[0].key_fingerprint);
  const e = crypto.encrypt(plain, { userId, provider });
  await db.query(
    `INSERT INTO ai_provider_keys (user_id, provider, key_ciphertext, key_iv, key_tag, key_version, key_fingerprint, key_last4, status, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ok', now())
     ON CONFLICT (user_id, provider) DO UPDATE SET
       key_ciphertext = EXCLUDED.key_ciphertext, key_iv = EXCLUDED.key_iv, key_tag = EXCLUDED.key_tag,
       key_version = EXCLUDED.key_version, key_fingerprint = EXCLUDED.key_fingerprint, key_last4 = EXCLUDED.key_last4,
       status = 'ok', checked_at = now()`,
    [userId, provider, e.ciphertext, e.iv, e.tag, KEY_VERSION, crypto.fingerprint(plain), last4(plain)],
  );
  return { sameAsBefore };
}

export async function deleteUserKey(db: Db, userId: string, provider: AiProviderId): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM ai_provider_keys WHERE user_id = $1 AND provider = $2', [userId, provider]);
  return rowCount === 1;
}

/** After a check or a rejected request with the user's key. */
export async function markUserKey(db: Db, userId: string, provider: AiProviderId, status: 'ok' | 'needs_attention'): Promise<void> {
  await db.query('UPDATE ai_provider_keys SET status = $3, checked_at = now() WHERE user_id = $1 AND provider = $2', [userId, provider, status]);
}

// ---------------------------------------------------------------- settings

export async function getAiSettings(db: Db, userId: string): Promise<AiSettings> {
  const { rows } = await db.query('SELECT default_provider, default_model, allow_sample_rows FROM user_ai_settings WHERE user_id = $1', [userId]);
  const r = rows[0];
  return {
    defaultModel: r?.default_provider ? { provider: r.default_provider, model: r.default_model } : null,
    allowSampleRows: r?.allow_sample_rows ?? false,
  };
}

export async function saveAiSettings(db: Db, userId: string, s: AiSettings): Promise<void> {
  await db.query(
    `INSERT INTO user_ai_settings (user_id, default_provider, default_model, allow_sample_rows) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET default_provider = EXCLUDED.default_provider, default_model = EXCLUDED.default_model,
       allow_sample_rows = EXCLUDED.allow_sample_rows`,
    [userId, s.defaultModel?.provider ?? null, s.defaultModel?.model ?? null, s.allowSampleRows],
  );
}

// ---------------------------------------------------------------- usage

export async function getAiUsage(db: Db, userId: string, limit: { max: number; windowMinutes: number }): Promise<AiUsage> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS requests,
            COALESCE(sum(changes_applied), 0)::int AS applied,
            COALESCE(sum(changes_discarded), 0)::int AS discarded,
            COALESCE(sum(input_tokens), 0)::int AS input_tokens,
            COALESCE(sum(output_tokens), 0)::int AS output_tokens,
            COALESCE(json_agg(provider) FILTER (WHERE provider IS NOT NULL), '[]') AS providers,
            (SELECT count(*)::int FROM ai_requests w WHERE w.user_id = $1 AND w.created_at > now() - make_interval(mins => $2)) AS used
     FROM ai_requests WHERE user_id = $1 AND created_at >= date_trunc('month', now())`,
    [userId, limit.windowMinutes],
  );
  const r = rows[0];
  const counts = new Map<AiProviderId, number>();
  for (const p of r.providers as AiProviderId[]) counts.set(p, (counts.get(p) ?? 0) + 1);
  return {
    month: {
      requests: r.requests,
      applied: r.applied,
      discarded: r.discarded,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      byProvider: [...counts].map(([provider, requests]) => ({ provider, requests })).sort((a, b) => b.requests - a.requests || a.provider.localeCompare(b.provider)),
    },
    limit: { ...limit, used: r.used },
  };
}
