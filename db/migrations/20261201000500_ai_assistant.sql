-- migrate:up
-- AI template assistant (docs/AI_ASSISTANT_PLAN.md §4.5).
-- Prompts and answers are never stored (decision C5); ai_requests holds metadata only.

CREATE TYPE ai_provider AS ENUM ('gemini', 'groq', 'openrouter');

-- Users' own API keys (M6). Workspace keys live in the environment, never here.
-- A key is stored encrypted (AES-256-GCM with AI_KEYS_SECRET, which is not in the database) so it can be used,
-- plus a keyed hash (HMAC-SHA256) that identifies it without revealing it (decision C1).
CREATE TABLE ai_provider_keys (
    user_id          uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider         ai_provider NOT NULL,
    key_ciphertext   bytea       NOT NULL CHECK (octet_length(key_ciphertext) BETWEEN 1 AND 2048),
    key_iv           bytea       NOT NULL CHECK (octet_length(key_iv) = 12),
    key_tag          bytea       NOT NULL CHECK (octet_length(key_tag) = 16),
    key_version      smallint    NOT NULL DEFAULT 1 CHECK (key_version > 0),   -- which AI_KEYS_SECRET (rotation)
    key_fingerprint  bytea       NOT NULL CHECK (octet_length(key_fingerprint) = 32),
    key_last4        text        NOT NULL CHECK (length(key_last4) = 4),
    status           text        NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'needs_attention')),
    checked_at       timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, provider)
);
CREATE TRIGGER ai_provider_keys_updated_at BEFORE UPDATE ON ai_provider_keys
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE user_ai_settings (
    user_id            uuid        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    default_provider   ai_provider,
    default_model      text        CHECK (length(default_model) BETWEEN 1 AND 200),
    -- Sample rows of a CSV may be sent to the provider only if this is on AND the user ticks the box for that file.
    allow_sample_rows  boolean     NOT NULL DEFAULT false,
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CHECK ((default_provider IS NULL) = (default_model IS NULL))
);
CREATE TRIGGER user_ai_settings_updated_at BEFORE UPDATE ON user_ai_settings
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One row per assistant request: rate limit (60 per user per 30 min), usage, and which requests shaped a version.
-- Inserted as 'in_progress' BEFORE the provider is called, so concurrent requests can't exceed the limit.
CREATE TABLE ai_requests (
    id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider          ai_provider NOT NULL,
    model             text        NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
    key_source        text        NOT NULL CHECK (key_source IN ('user', 'workspace')),
    key_fingerprint   bytea       CHECK (octet_length(key_fingerprint) = 32),   -- which user key (null: workspace key)
    purpose           text        NOT NULL CHECK (purpose IN ('edit_template', 'create_template')),
    template_id       uuid        REFERENCES templates(id) ON DELETE SET NULL,
    outcome           text        NOT NULL DEFAULT 'in_progress' CHECK (outcome IN
                          ('in_progress', 'ok', 'repaired', 'invalid_output', 'provider_error', 'rate_limited', 'timeout', 'cancelled')),
    error_code        text        CHECK (length(error_code) <= 50),
    attempts          smallint    NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),   -- 2 = the answer was repaired once
    input_tokens      integer     CHECK (input_tokens >= 0),
    output_tokens     integer     CHECK (output_tokens >= 0),
    latency_ms        integer     CHECK (latency_ms >= 0),
    changes_proposed  integer     NOT NULL DEFAULT 0 CHECK (changes_proposed >= 0),
    changes_applied   integer     CHECK (changes_applied >= 0),
    changes_discarded integer     CHECK (changes_discarded >= 0),
    created_at        timestamptz NOT NULL DEFAULT now(),
    finished_at       timestamptz,
    CONSTRAINT ai_requests_finished_chk CHECK ((outcome = 'in_progress') = (finished_at IS NULL)),
    CONSTRAINT ai_requests_error_chk CHECK ((outcome IN ('ok', 'repaired', 'in_progress')) = (error_code IS NULL))
);
CREATE INDEX ai_requests_user_time_idx ON ai_requests (user_id, created_at DESC);   -- rate limit + usage

-- Which assistant requests (and so which models) helped write a version; filled by the server, never the client.
-- {"models": [{"provider": "gemini", "model": "gemini-3.5-flash"}], "requests": 3}
ALTER TABLE template_versions ADD COLUMN ai_assist jsonb
    CHECK (ai_assist IS NULL OR (jsonb_typeof(ai_assist -> 'models') = 'array' AND jsonb_typeof(ai_assist -> 'requests') = 'number'));

-- migrate:down
ALTER TABLE template_versions DROP COLUMN ai_assist;
DROP TABLE ai_requests;
DROP TABLE user_ai_settings;
DROP TABLE ai_provider_keys;
DROP TYPE ai_provider;
