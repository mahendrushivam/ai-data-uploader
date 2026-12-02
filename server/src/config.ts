import { z } from 'zod';
import { parseAllowList } from './ai/catalog.js';
import { parseSecret } from './ai/keyCrypto.js';

/** "true"/"false" from the environment. (z.coerce.boolean would turn the string "false" into true.) */
const envBool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** A secret that may be unset or empty (empty = not set). */
const optionalSecret = z
  .string()
  .optional()
  .transform((v) => v?.trim() || undefined);

/** All runtime configuration comes from environment variables, validated once at start-up. */
const schema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  /** Phase 1 limits (agreed): 5 MB and 20,000 rows per file. */
  MAX_FILE_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  MAX_ROWS: z.coerce.number().int().positive().default(20_000),
  /** How often the worker looks for queued uploads. */
  WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),

  /** Session cookie. Secure defaults to true in production; local Docker over plain http sets it false. */
  COOKIE_SECURE: envBool.optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(14),
  /** Behind nginx: take the client IP from X-Forwarded-For (only enable behind a trusted proxy). */
  TRUST_PROXY: envBool.default('false'),
  /** Login rate limiting: failed attempts allowed per email (since its last success) and per IP. */
  LOGIN_MAX_FAILURES_PER_EMAIL: z.coerce.number().int().positive().default(5),
  LOGIN_MAX_FAILURES_PER_IP: z.coerce.number().int().positive().default(20),
  LOGIN_WINDOW_MINUTES: z.coerce.number().int().positive().default(15),

  /**
   * AI template assistant (docs/AI_ASSISTANT_PLAN.md). Off unless the deployment turns it on: the release config
   * (docker-compose.yml, .env.example) sets it to true.
   */
  AI_ENABLED: envBool.default('false'),
  /** Env-level (workspace) keys, also used for testing (§0.1 C1). Empty = provider not connected. */
  GEMINI_API_KEY: optionalSecret,
  GROQ_API_KEY: optionalSecret,
  OPENROUTER_API_KEY: optionalSecret,
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(45_000),
  /** Includes "thinking" tokens on models that think (Gemini 2.5+/3.x), hence more than the answer needs. */
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(65_536).default(8192),
  /** Our own limit, checked before any provider call (decision C4): 60 assistant requests per user per 30 minutes. */
  AI_MAX_REQUESTS_PER_WINDOW: z.coerce.number().int().positive().default(60),
  AI_RATE_WINDOW_MINUTES: z.coerce.number().int().positive().default(30),
  /** How long a provider's model list is cached. */
  AI_MODELS_CACHE_SECONDS: z.coerce.number().int().min(0).default(600),
  /** Optional operator allowlist, e.g. "gemini:gemini-3.5-*,openrouter:anthropic/*". Unset = every usable model. */
  AI_ALLOWED_MODELS: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseAllowList(v);
      } catch (e) {
        ctx.addIssue({ code: 'custom', message: (e as Error).message });
      }
    }),
  /**
   * Encrypts users' own API keys (M6). 32 random bytes in base64 (`openssl rand -base64 32`). Never stored in the
   * database. Unset = users can't save their own keys (workspace keys still work).
   */
  AI_KEYS_SECRET: optionalSecret.superRefine((v, ctx) => {
    if (!v) return;
    try {
      parseSecret(v);
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: (e as Error).message });
    }
  }),
  /** Development and tests only: fake providers in-process (no keys, no network). Refused in production. */
  AI_FAKE: envBool.default('false'),
}).refine((c) => !(c.AI_FAKE && c.NODE_ENV === 'production'), { message: 'AI_FAKE must not be used in production', path: ['AI_FAKE'] });

export type Config = Omit<z.infer<typeof schema>, 'COOKIE_SECURE'> & { COOKIE_SECURE: boolean };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const data = parsed.data;
  return { ...data, COOKIE_SECURE: data.COOKIE_SECURE ?? data.NODE_ENV === 'production' };
}
