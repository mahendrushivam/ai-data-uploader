/**
 * ai_requests: the per-user rate limit (decision C4), the usage log (metadata only, decision C5), and which
 * requests helped write a template version (template_versions.ai_assist).
 */
import type { AiProviderId } from '@datadesk/shared/api';
import type { Db } from '../db.js';
import { withTransaction } from '../templates/repo.js';

export type RequestOutcome = 'ok' | 'repaired' | 'invalid_output' | 'provider_error' | 'rate_limited' | 'timeout' | 'cancelled';

export interface AiAssist {
  models: { provider: AiProviderId; model: string }[];
  requests: number;
}

/**
 * Counts the user's requests in the window and, if under the limit, records this one as in progress, all under
 * a per-user lock, so concurrent requests can't both take the last slot. Returns the seconds to wait otherwise.
 */
export async function beginRequest(
  db: Db,
  r: {
    userId: string;
    provider: AiProviderId;
    model: string;
    purpose: 'edit_template' | 'create_template';
    templateId: string | null;
    keySource: 'user' | 'workspace';
    keyFingerprint: Buffer | null;
  },
  limit: { max: number; windowMinutes: number },
): Promise<{ ok: true; id: string } | { ok: false; retryAfterS: number; used: number }> {
  return withTransaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 42))', [`ai_requests:${r.userId}`]);
    const { rows } = await client.query<{ used: number; wait: number | null }>(
      `SELECT count(*)::int AS used,
              ceil(extract(epoch FROM min(created_at) + make_interval(mins => $2) - now()))::int AS wait
       FROM ai_requests WHERE user_id = $1 AND created_at > now() - make_interval(mins => $2)`,
      [r.userId, limit.windowMinutes],
    );
    if (rows[0].used >= limit.max) return { ok: false, retryAfterS: Math.max(1, rows[0].wait ?? 1), used: rows[0].used };
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO ai_requests (user_id, provider, model, key_source, key_fingerprint, purpose, template_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [r.userId, r.provider, r.model, r.keySource, r.keyFingerprint, r.purpose, r.templateId],
    );
    return { ok: true, id: inserted[0].id };
  });
}

export async function finishRequest(
  db: Db,
  id: string,
  f: { outcome: RequestOutcome; errorCode?: string | null; attempts: number; inputTokens: number; outputTokens: number; latencyMs: number; changesProposed: number },
): Promise<void> {
  await db.query(
    `UPDATE ai_requests
     SET outcome = $2, error_code = $3, attempts = $4, input_tokens = $5, output_tokens = $6, latency_ms = $7,
         changes_proposed = $8, finished_at = now()
     WHERE id = $1`,
    [id, f.outcome, f.outcome === 'ok' || f.outcome === 'repaired' ? null : (f.errorCode ?? f.outcome), f.attempts, f.inputTokens, f.outputTokens, f.latencyMs, f.changesProposed],
  );
}

/** What the user did with a suggestion (feeds usage and model quality). False if it isn't theirs. */
export async function recordOutcome(db: Db, userId: string, id: string, o: { applied: number; discarded: number }): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE ai_requests SET changes_applied = $3, changes_discarded = $4
     WHERE id = $1 AND user_id = $2 AND outcome IN ('ok', 'repaired')`,
    [id, userId, o.applied, o.discarded],
  );
  return rowCount === 1;
}

/**
 * The models that helped write a version, from the user's own successful requests. Ids the client sends that
 * aren't this user's (or didn't succeed) are ignored, so the record can't be forged.
 */
export async function aiAssistFor(db: Db, userId: string, ids: string[]): Promise<AiAssist | null> {
  if (!ids.length) return null;
  const { rows } = await db.query<{ provider: AiProviderId; model: string; n: number }>(
    `SELECT provider, model, count(*)::int AS n FROM ai_requests
     WHERE user_id = $1 AND id = ANY($2::uuid[]) AND outcome IN ('ok', 'repaired')
     GROUP BY provider, model ORDER BY min(created_at)`,
    [userId, ids],
  );
  if (!rows.length) return null;
  return { models: rows.map((r) => ({ provider: r.provider, model: r.model })), requests: rows.reduce((n, r) => n + r.n, 0) };
}
