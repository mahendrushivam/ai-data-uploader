# Provider responses: mocked now, recorded later

Each file is `{ "synthetic": true|false, "source": …, "note"?: …, "response": { "status", "headers", "body" } }`.

- **`<provider>/*.json` (`"synthetic": true`)**: written by hand, **shaped after each provider's public API docs** (the
  `source` field links them). They drive the mock providers (`npm run ai:smoke -- --mock`), the smoke unit tests and the server's adapter tests (`server/src/ai/*.test.ts`).
  They are *assumptions* until a real run confirms them. The ones we're least sure of have a `note`:
  - Gemini reports a bad key as **HTTP 400** with `reason: API_KEY_INVALID` (not 401), and gives the retry delay in `RetryInfo.retryDelay`.
  - Groq **refuses `response_format: json_schema`** for `llama-3.3-70b-versatile`. The mock does this so the `json_object` fallback gets exercised.
  - OpenRouter's 429 has **no** retry delay.
  - OpenRouter lists **`anthropic/claude-sonnet-4` with `tools` but not `response_format`**, so it's called in tools mode (`chat-tools-success`).
  - OpenRouter can report an upstream failure as **HTTP 200 with an `error` object** (`error-upstream-in-200`).
  - The Gemini 3.5 model ids and limits follow the product owner's choice (plan §0.2). They're not confirmed against the live API yet.
- **`<provider>/recorded/*.json` (`"synthetic": false`)**: real responses saved by `npm run ai:smoke -- --record`, with
  keys replaced by `<REDACTED>`. Request headers (where keys travel) are never saved. Review and commit them. M1's
  adapter tests use a recording when one exists.
- **`SPIKE_REPORT.md`**: the report of the last recorded real run.

| Provider | Files |
|---|---|
| Gemini | `models`, `generate-success`, `error-invalid-key`, `error-rate-limit`, `error-model-not-found` |
| Groq | `models`, `chat-success`, `error-invalid-key`, `error-rate-limit`, `error-model-not-found`, `error-json-schema-unsupported` |
| OpenRouter | `models`, `key`, `chat-success`, `chat-tools-success`, `error-invalid-key`, `error-rate-limit`, `error-no-credits`, `error-model-not-found`, `error-upstream-in-200` |
