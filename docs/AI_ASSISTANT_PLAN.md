# DataDesk: AI template assistant, proposed plan

**Status:** ✅ **Released as v0.2.0 (M0–M7 done); no open questions.** See [`RELEASE_NOTES.md`](../RELEASE_NOTES.md) and the [test report](TEST_REPORT.md). The real-key evaluation passed with Gemini and Groq. Key storage (Q8) is confirmed as encryption with `AI_KEYS_SECRET`, documented in the [README](../README.md#how-api-keys-are-stored-decision-v020).

Companion documents:
- [`mockups/ai-assistant-mockups.html`](./mockups/ai-assistant-mockups.html): screens 12–17 (PNGs in `mockups/png/12-…` to `17-…`)
- [`PLAN.md`](./PLAN.md) (Phase 1 plan; this document uses the same format) · [`DATABASE.md`](./DATABASE.md)

## 0. Summary

Two additions to the existing CSV uploader:

1. **Several AI providers:** Google **Gemini**, **Groq** and **OpenRouter**, each with its live list of models. Each provider can be connected with the user's own key or with a workspace key set on the server.
2. **AI assistant in the template builder:** the user picks a provider and model and describes what they want in plain language. The assistant can **update** columns and rules, **add** columns, **remove** columns, or **create a new template**.

**Main design choice: the AI suggests and the user decides.** The model never writes to the database. It returns a
*change set*. DataDesk applies it to a copy of the builder draft, checks the result with the same shared
`templateInputSchema` the builder and API already use, and shows it as a diff in the column table. The user applies it to the draft, and
then saves with the existing **Save as vN** button. Versioning, ownership checks and validation don't change at all.

| | |
|---|---|
| Estimated effort | **≈ 16.5 engineer-days + 2 days buffer** (≈ 3.5–4 weeks for one engineer, ≈ 2–2.5 weeks for two) |
| First internal demo | end of **M4** (edit a template with AI, env keys, behind a feature flag) |
| New runtime dependencies | **none planned** (Node 22 `fetch` for all three providers; no provider SDKs) |
| New tables | 3 (`ai_provider_keys`, `user_ai_settings`, `ai_requests`) + 1 column (`template_versions.ai_assist`) |

## 0.1 Decisions confirmed with you

| # | Your input | What we do | Where it changes the plan |
|---|---|---|---|
| C1 | Keep **env-level keys** (also for testing). All other API keys are **stored in the backend with hashing**. | Workspace keys come from `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENROUTER_API_KEY`. User keys are stored in the database **encrypted** (AES-256-GCM), plus an HMAC-SHA256 **fingerprint** (a keyed hash). See the note below. | §3, §4.5, §7, M6 |
| C2 | **Mocked responses** during this build session. **You verify real keys manually.** | Every automated test uses mock providers built from synthetic fixtures (`fixtures/ai/providers/`). You run `npm run ai:smoke -- --record` with real keys. That records real responses (keys removed) and a report. | §6, M0 |
| C3 | **Create sample data** for testing files | `fixtures/ai/`: a CRM leads CSV (create-from-file flow, screen 16), a prompt-injection CSV (M7 evals), the Support tickets v2 template as JSON, and the 5 smoke-test cases. The existing `fixtures/tickets_oct*.csv` cover the edit flow. | M0, M5, M7 |
| C4 | At most **60 AI calls per user per 30 minutes** | Our own limit is checked *before* any provider call, counted from `ai_requests`: `AI_MAX_REQUESTS_PER_WINDOW=60`, `AI_RATE_WINDOW_MINUTES=30`. Request 61 within 30 min → HTTP 429 with the wait time. | §3, §4.7, M3, screens 12 and 17 |
| C5 | **Don't store conversations** for now. Add them in the next release phase | The conversation lives only in the browser tab. Only metadata goes into `ai_requests`. Saved conversations are on the next-phase list (§8) | §3, §8 |

**Note on C1: hashing vs. encryption.** A hash can't be reversed. But every call to Gemini, Groq or OpenRouter must send the
**original** key, so a key stored *only* as a hash could never be used. We therefore store each key two ways:
- **Encrypted**, so the server can use it. AES-256-GCM with a secret from the environment (`AI_KEYS_SECRET`), which is never stored in the database.
- **As a fingerprint:** a keyed hash, HMAC-SHA256(`AI_KEYS_SECRET`, key). It lets us spot the same key being saved again and record *which* key served a request (`ai_requests.key_fingerprint`) without storing the key itself.

The browser only ever sees the last 4 characters. ✔ **Confirmed at release (Q8):** keys are encrypted with `AI_KEYS_SECRET`. The full rationale and operating guidance are in the [README](../README.md#how-api-keys-are-stored-decision-v020).

**Questions you didn't answer.** We're going ahead with the recommendations: live model list with curated tags (Q3), "Create with AI" only on the Templates page (Q5),
and default models chosen from your real-key run (Q7). Q6 is replaced by C4.

## 0.2 Model choices (your analysis)

| # | Provider | Recommended | Best quality | Lowest cost | Source |
|---|---|---|---|---|---|
| C6 | Gemini | `gemini-3.5-flash` | ~~`gemini-3.5-pro`~~ → **`gemini-3.6-flash`** (after your real run) | `gemini-3.5-flash-lite` | your analysis |
| C7 | OpenRouter | `anthropic/claude-sonnet-4` | n/a | n/a | your analysis |
| n/a | Groq | `llama-3.3-70b-versatile` | n/a | n/a | M0 candidate, unchanged (you didn't name one). Confirmed or replaced by the real run |

They live in **one file**, `server/src/ai/catalog.ts` (tags, labels and per-model settings), so a future change is a one-line edit.
The smoke test defaults to the same models.

**What M1 did because of these choices** (details in M1 below):
1. **The model ids aren't verified yet.** This environment has no internet access, so `gemini-3.5-*` and `anthropic/claude-sonnet-4` can't be looked up. That's safe by design:
   - The picker always shows the provider's **live** list, so a curated id the provider doesn't list is simply not shown.
   - The server logs a warning ("update catalog.ts").
   - The next model is preselected instead.
   - The smoke report's "Model in list" column confirms each id in your real run.
2. **Claude Sonnet 4 needed a third output mode.** On OpenRouter, Anthropic models are expected to list `tools` but not `response_format`. This is an assumption to confirm in your run. M0's filter would have **hidden** Claude Sonnet 4 entirely. M1 therefore adds **tools mode**: the model is forced to call one function (`propose_template_changes`) whose parameters are the wire schema. OpenRouter's `supported_parameters` picks the mode per model: `structured_outputs` → json_schema, `response_format` → json_object, `tools` → tools.
3. **Gemini 3.x runs at its default temperature.** Google's guidance for Gemini 3 models is to keep the default, so the 3.5 entries send none. Other models use 0.2. Please confirm for 3.5 in your run.
4. **Thinking tokens count as output on Gemini 2.5+/3.x.** `AI_MAX_OUTPUT_TOKENS` defaults to 8192, not 4096, so answers aren't cut off. The report flags any answer that was.

## 0.3 Findings from your real-key run (worked into M2+M3)

| Finding | What we did | Where |
|---|---|---|
| **Best quality model:** replace `gemini-3.5-pro` with `gemini-3.6-flash` | Catalog, fixtures, tests and mockups updated. Like the other 3.x models, it runs at the provider's default temperature | `server/src/ai/catalog.ts` |
| **`update_column_and_rule` failed:** "update_column has nothing to change; missing: set_rule text" | The likely cause is that the model put the max-length **rule inside an otherwise empty `update_column`** (the flat wire format has a `rule` field on every change). Fixed in three layers: **(1)** the prompt now says "every rule is its own set_rule change" and shows a worked example on a *different* template (so the test cases aren't given away); **(2)** `normalizeWire` moves such a rule into its own `set_rule`, and tells the user in a note; **(3)** anything still wrong gets the one **repair round** | `shared/src/aiPrompt.ts`, `shared/src/templateChanges.ts`, `server/src/ai/assist.ts` |
| **`type_change_with_rule` failed:** "missing: update_column ticket_id" (with no other problem) | The pattern rule was accepted, so `ticket_id` had become text. That means the model most likely **removed `ticket_id` and added it back** as text. This passes the checks but silently **loses its aliases ("Ticket #", "id"), its unique rule and its position**. Fixed with: **(1)** a prompt rule ("never remove and re-add; use update_column"); **(2)** `normalizeWire` turns remove K + add K into `update_column K`, keeping aliases, rules and position | same |
| These two causes are **reconstructed from the messages**. The raw answers weren't shared | Both shapes are now regression tests (shared, API and smoke). The smoke report now shows **what each answer contained** for any failed case, and `--show-answers` prints the raw answers, so the next run is diagnosable without guessing | `scripts/ai-smoke/` |
| Set-up works on **macOS**; Linux needed a fix | Root cause: the lockfile listed only argon2's **Apple Silicon** binary. The 12 missing platform entries were added with registry integrity hashes (+204 lines, nothing else changed). A clean `npm ci` on Linux now installs `argon2-linux-x64-gnu` and the API starts. The README has a Linux note | `package-lock.json`, `README.md` |

**Please re-run** `npm run ai:smoke -- --show-answers` (optionally with `--record`). The report now has separate **First try** and **Passed (after repair)** columns, so we can see how much each fix contributes per model.

## 1. Requirements traceability

| # | Requirement | Covered by | Mockup |
|---|---|---|---|
| R1 | Several AI providers: Gemini, Groq, OpenRouter | M1 (provider layer, workspace keys), M6 (user keys, settings) | 12 |
| R2 | Their models are available | M1: live model list per provider, filtered to models that can return structured output, with curated tags | 12, 13 |
| R3 | User picks provider and model in the template assistant | M4: one combined picker in the assistant tab, remembered per user | 13 |
| R4 | Assistant **updates** columns and rules | M2 `update_column` / `set_rule` / `remove_rule` / `move_column`, M3 API, M4 UI | 14, 15 |
| R5 | Assistant **adds** columns | M2 `add_column`, M4 | 14 |
| R6 | Assistant **removes** columns | M2 `remove_column`, M4 (with a confirmation for large removals) | 14, 17g |
| R7 | Assistant **creates a new template** | M5: "✦ Create with AI" (description plus optional sample CSV) that opens an unsaved draft in the builder | 16 |

### Acceptance criteria (all automated in M7)

| # | Done when | Verified by |
|---|---|---|
| A1 | The user can choose any connected provider and any listed model, and the choice is remembered | UI tests (picker), API test (`/api/ai/models`, settings) |
| A2 | "Add a required priority column (low/medium/high)" → Apply → Save creates **v3** with that column, and the next upload uses v3 | e2e with the fake provider |
| A3 | Updating a type/required/alias/rule and removing a column both work through the assistant, shown as a diff before Apply | unit (`applyChanges`) + UI + e2e |
| A4 | "Create with AI" from a description (and from a CSV's headers) opens a valid unsaved draft. Create template saves v1 | e2e with the fake provider |
| A5 | **Invalid AI output never reaches the draft.** After one repair attempt it's shown as an error, and nothing changes | API tests with scripted bad answers |
| A6 | Each provider error (auth, rate limit, timeout, unavailable) shows its own plain message with a next step | API + UI tests with recorded responses |
| A7 | **No API key reaches the browser, the logs or the database in plain text** | API test (responses), log-redaction test, schema test (only ciphertext columns) |
| A8 | Without the user's opt-in, no upload data or sample rows are sent to a provider | API test inspects the outgoing request body of the fake provider |

**Status after M6:** all eight are covered by tests.
- A1: picker and settings UI/API tests.
- A2, A4: Playwright e2e with fake providers.
- A3: unit, UI and e2e tests.
- A5, A6: API and UI tests.
- A7: API responses, logs and the database checked.
- A8: API and UI tests.

M7 links each one in the release notes and adds the live evaluation.

## 2. How we work

- Same as Phase 1: **one milestone at a time**, and each ends with a short report (built, verified, actual time). The next starts after your OK.
- Sizes are **ideal engineer-days**. We re-estimate after M0, when the provider behaviour has been checked for real.
- **Everything ships behind `AI_ENABLED=false`** until M7, so `main` stays releasable.
- Existing quality gates stay: coverage ≥ 95% statements / 90% branches, `npm run typecheck`, lockfile check.

## 3. Decisions proposed (please confirm)

| Topic | Proposal | Why |
|---|---|---|
| Who writes the template | **The AI suggests a change set and the user applies and saves it.** The AI can't save. | Keeps versioning, review and validation as they are. Prompt injection can't cause changes on its own. |
| Change format | A **change set** of 7 operations (§4.3), used for editing *and* creating (create = changes to an empty template) | One format, one validator, one diff view |
| Validation | The result must pass `templateInputSchema` + the server's RE2 pattern check. **One** automatic repair round with the errors sent back to the model | The same rules that already protect saving |
| Testing ✔ C2 | **Mock providers** (synthetic fixtures) in every automated test. **Real keys are checked manually** with `npm run ai:smoke` | No keys or network needed in CI. The real run's recordings replace the assumptions |
| Where AI calls run | **Server only** (`/api/ai/*`). The browser never talks to a provider | Keys stay on the server. The nginx CSP `connect-src 'self'` stays unchanged |
| Keys ✔ C1 | **Workspace keys** from the environment (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`), also used for testing, **and** optional **user keys** stored in the backend: encrypted (AES-256-GCM) plus an HMAC-SHA256 fingerprint. A user's own key takes priority | Self-hosted teams need zero setup, and users can use their own quota. A stored key must stay usable, so it's encrypted; the fingerprint is the hash (§0.1) |
| Models ✔ C6/C7 | **Live list** from each provider's models API (cached 10 min), limited to models that can return structured output (json_schema, json_object or tools). Curated tags in `server/src/ai/catalog.ts` (Recommended / Best quality / Lowest cost, §0.2). Optional operator allowlist `AI_ALLOWED_MODELS` | New models appear without a release, and operators keep control of cost |
| What is sent | Template definition **always**. CSV **headers** when a sample is attached. **Sample rows only if the user opts in** (off by default, asked again per file). Never upload data | Privacy by default |
| What is stored ✔ C5 | **Metadata only** (`ai_requests`: provider, model, tokens, time, outcome). **No prompts or answers.** The conversation lives in the browser tab | Nothing sensitive at rest. Saved conversations come in the next release phase |
| Providers' APIs | Gemini: native `generateContent` with JSON `responseSchema`. Groq and OpenRouter: their OpenAI-compatible chat-completions APIs, so one adapter serves both. Built in M1 | 2 adapters, not 3 |
| Limits ✔ C4 | **60 AI requests per user per 30 minutes** (`AI_MAX_REQUESTS_PER_WINDOW`, `AI_RATE_WINDOW_MINUTES`), 45 s timeout, capped output tokens, at most 100 changes per answer, 200 columns (the existing limit) | Keeps within provider quotas and controls cost. Same pattern as the login rate limit |

## 4. Design

### 4.1 Architecture
```
Builder (browser)                                  DataDesk API (Fastify)                          Providers
┌──────────────────────────────┐  POST /api/ai/   ┌────────────────────────────────────┐  HTTPS   ┌──────────────┐
│ Assistant tab                │  template-assist │ rate limit (ai_requests)           │ ───────► │ Gemini       │
│  model picker ───────────────┼─────────────────►│ resolve key (user ▸ workspace)     │          │ Groq         │
│  chat + change cards         │  {provider,model,│ build prompt (from shared/ consts) │ ◄─────── │ OpenRouter   │
│                              │   draft, msgs}   │ provider adapter → JSON            │          └──────────────┘
│ applyChanges(draft, changes) │◄─────────────────│ parse wire → zod → applyChanges    │
│ diff in column table         │ {reply, changes, │ validate (templateInputSchema+RE2) │
│ Apply → draft  → Save as vN  │  warnings, check}│  └ invalid? one repair round       │
│  (existing PUT /templates)   │                  │ log metadata → ai_requests         │
└──────────────────────────────┘                  └────────────────────────────────────┘
```
`shared/` gets the change-set schema and `applyChanges`/`diffTemplates`. The server uses them to validate,
and the browser uses them to preview, re-apply to the current draft and detect stale changes. Both sides use the
same code, as the rules engine already does.

### 4.2 Provider layer (`server/src/ai/`)
```ts
interface AiProvider {
  id: 'gemini' | 'groq' | 'openrouter';
  listModels(key: string): Promise<ModelInfo[]>;   // id, label, contextWindow, structuredOutput: 'json_schema' | 'json_mode' | 'tools' | null
  generate(key: string, req: GenerateRequest): Promise<GenerateResult>;  // system, messages, jsonSchema, maxOutputTokens, signal
  test(key: string): Promise<void>;
}
// Errors are normalised to AiError{ code: 'auth' | 'no_credits' | 'rate_limit' | 'model_not_found' | 'unsupported_format' | 'bad_request' |
//                                    'unavailable' | 'timeout' | 'network', retryAfterS }   (draft: scripts/ai-smoke/providers.ts)
```
| Provider | Chat API | Models list | Structured output | Auth |
|---|---|---|---|---|
| Gemini | native `models/{model}:generateContent` | `GET /v1beta/models` (keep those supporting `generateContent`; follows `nextPageToken`) | `responseMimeType: application/json` + `responseSchema` (converted to Gemini's OpenAPI subset). A bad key is **HTTP 400** `API_KEY_INVALID` | `x-goog-api-key` header (never in the URL) |
| Groq | OpenAI-compatible `/openai/v1/chat/completions` | `GET /openai/v1/models` (no capability field) | `response_format` json_schema; if the model refuses it, **one retry in json_object mode** | Bearer |
| OpenRouter | OpenAI-compatible `/api/v1/chat/completions` | `GET /api/v1/models` (has `supported_parameters`, context length, pricing) | per model: `structured_outputs` → json_schema, `response_format` → json_object, `tools` → **forced tool call** (Claude Sonnet 4). Key check: `GET /api/v1/key` (free) | Bearer (+ `HTTP-Referer`/`X-Title` app headers) |

- **Base URLs are fixed in code** (no user-supplied endpoints, so no server-side request forgery (SSRF)). Adapters receive `fetch` as a parameter, so tests inject recorded responses without network access.
- **Wire format vs. strict format:** the providers' JSON-schema support differs (Gemini accepts only a subset of OpenAPI schema). So the model is asked for a
  simple *wire* schema (a flat object per change: `op` plus optional fields), and the server converts it to the strict zod union.
  **Whatever the provider promises, the answer is always checked with zod.**
- Retries: one retry on 5xx and network errors, none on 4xx. A 429 passes `retry-after` back to the UI (screen 17c).

### 4.3 Change set (`shared/src/templateChanges.ts`)
```ts
type TemplateChange =
  | { op: 'add_column';      column: ColumnInput; after?: string | null }   // key optional → toColumnKey(name)
  | { op: 'update_column';   key: string; set: Partial<{ name; type; required; delimiter; aliases }> }
  | { op: 'remove_column';   key: string }
  | { op: 'move_column';     key: string; after: string | null }
  | { op: 'set_rule';        key: string; rule: Rule }          // adds, or replaces the rule of that type (one per type)
  | { op: 'remove_rule';     key: string; ruleType: RuleType }
  | { op: 'update_template'; set: Partial<{ name; description; hasHeaderRow; allowExtraColumns }> };

interface AssistantAnswer { reply: string; changes: TemplateChange[]; warnings: { change: number | null; message: string }[] }
```
Example answer for screen 14:
```json
{ "reply": "Here are 3 changes. I put priority after label…",
  "changes": [
    { "op": "add_column", "after": "label", "column": { "name": "priority", "type": "select", "required": true,
      "aliases": ["prio", "urgency"], "rules": [{ "type": "allowed_values", "params": { "values": ["low","medium","high"] } }] } },
    { "op": "remove_column", "key": "source_url" },
    { "op": "update_column", "key": "confidence", "set": { "required": true } } ],
  "warnings": [{ "change": 2, "message": "Files with empty confidence cells will now fail" }] }
```
- `applyChanges(draft, changes) → { draft, results[] }` is pure. Each change is `applied` or `skipped(reason)`, for example when a column key no longer exists (screen 17h).
  A type change drops rules that no longer fit, using the existing `withType` rule (moved from `src/lib/templateDraft.ts` to `shared/`), and the diff shows what was dropped.
- **Accepted if it adds no new validation errors.** Problems already in the draft are reported but don't block, and the user can ask the assistant to fix them.
- **Guard for destructive changes:** removing more than half of the columns, or more than 20 changes at once, needs a typed confirmation (screen 17g).
- `diffTemplates(before, after)` drives the row markers (NEW / CHANGED / REMOVED) and the change cards.

### 4.4 Prompt
Built on the server from **shared constants**, so it can't drift from the real rules: `COLUMN_TYPES`, `RULES_FOR_TYPE`,
`RULE_LABELS`, limits, plus the 7 operations and 3 short examples. Then the current draft (JSON), the **last 10 messages**,
the user's message, and the CSV headers (plus rows if opted in) when attached. Template and CSV content is wrapped as
*data*, and the instructions say never to follow instructions found inside it. Templates have at most 200 columns, so the prompt
is small (typically < 8k tokens) and no truncation logic is needed.

### 4.5 Data model (migration `20261201000500_ai_assistant.sql`)
```sql
CREATE TYPE ai_provider AS ENUM ('gemini', 'groq', 'openrouter');

CREATE TABLE ai_provider_keys (                 -- user keys only (workspace keys live in env)
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider ai_provider NOT NULL,
  key_ciphertext bytea NOT NULL, key_iv bytea NOT NULL CHECK (octet_length(key_iv) = 12),
  key_tag bytea NOT NULL CHECK (octet_length(key_tag) = 16), key_version smallint NOT NULL DEFAULT 1,  -- for AI_KEYS_SECRET rotation
  key_fingerprint bytea NOT NULL CHECK (octet_length(key_fingerprint) = 32),  -- HMAC-SHA256(AI_KEYS_SECRET, key): the "hash" (§0.1 C1)
  key_last4 text NOT NULL CHECK (length(key_last4) = 4),
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'needs_attention')), checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider));

CREATE TABLE user_ai_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  default_provider ai_provider, default_model text CHECK (length(default_model) <= 200),
  allow_sample_rows boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE ai_requests (                      -- metadata only: no prompt, no answer
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider ai_provider NOT NULL, model text NOT NULL, key_source text NOT NULL CHECK (key_source IN ('user', 'workspace')),
  key_fingerprint bytea,                        -- which user key served it (null for workspace keys)
  purpose text NOT NULL CHECK (purpose IN ('edit_template', 'create_template')),
  template_id uuid REFERENCES templates(id) ON DELETE SET NULL,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'repaired', 'invalid_output', 'provider_error', 'rate_limited', 'timeout', 'cancelled')),
  error_code text, input_tokens int, output_tokens int, latency_ms int NOT NULL,
  changes_proposed int NOT NULL DEFAULT 0, changes_applied int,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ai_requests_user_time_idx ON ai_requests (user_id, created_at DESC);   -- 60 per 30 min limit + usage

ALTER TABLE template_versions ADD COLUMN ai_assist jsonb;   -- {"models":[{"provider":"gemini","model":"…"}],"requests":3}
```
`ai_assist` is filled **by the server** from the user's own `ai_requests` rows referenced at save time (we don't trust model names sent by the client).

### 4.6 API
| Method & path | Purpose |
|---|---|
| `GET /api/ai/providers` | Status per provider: `user_key` / `workspace_key` / `not_connected` / `needs_attention`, last 4, checked time. **Never the key.** |
| `PUT /api/ai/providers/:provider/key` | `{ apiKey }`: test, then encrypt and store. 400 with a plain reason if the test fails |
| `DELETE /api/ai/providers/:provider/key` | Remove the user key (falls back to the workspace key, if any) |
| `POST /api/ai/providers/:provider/test` | Re-check the key that's in use |
| `GET /api/ai/models` | Models grouped by provider for the picker (cached 10 min per provider and key source) |
| `GET / PUT /api/ai/settings` | Default provider and model, `allowSampleRows` |
| `POST /api/ai/template-assist` | `{ provider, model, mode: 'edit' \| 'create', templateId?, draft, message, history[≤10], sample?: { file, headers, rows? } }` → `TemplateAssistResponse` (`shared/src/api.ts`): `{ requestId, reply, changes, notes, warnings, confirm, diff, existingErrors, repaired, sampleRowsSent, usage }`. **Errors:** 429 `ai_request_limit` (ours, with `Retry-After`), 429 `ai_rate_limit` (provider), 422 `ai_invalid_output` (failed twice), 504 `ai_timeout`, 400 `ai_not_connected` / `ai_model_not_found` / …, 502 for other provider failures (**never 401**, which the web app treats as signed out), each with `details.retryAfterS` |
| `POST /api/ai/requests/:id/outcome` | `{ applied, discarded }`: feeds usage numbers and model quality |
| `PUT /api/templates/:id`, `POST /api/templates` | Unchanged, plus an optional `aiRequestIds[]` that sets `template_versions.ai_assist` |

All routes require a session and filter by owner, as today. They return **404 when `AI_ENABLED=false`**.

### 4.7 Configuration (added to `server/src/config.ts`)
`AI_ENABLED` · `GEMINI_API_KEY` · `GROQ_API_KEY` · `OPENROUTER_API_KEY` (all optional) · `AI_KEYS_SECRET` (32-byte base64, required
when user keys are enabled) · `AI_MAX_REQUESTS_PER_WINDOW=60` · `AI_RATE_WINDOW_MINUTES=30` · `AI_REQUEST_TIMEOUT_MS=45000` · `AI_MAX_OUTPUT_TOKENS=8192` (thinking tokens count as output) ·
`AI_ALLOWED_MODELS` (optional allowlist, e.g. `gemini:gemini-3.5-*,openrouter:anthropic/*`) · `AI_MODELS_CACHE_SECONDS=600` · `AI_FAKE` (in-process fake providers for dev/tests; **refused in production**). Fastify's logger gets `redact` for
`authorization`, `x-goog-api-key` and `apiKey`.

## 5. Milestones

| # | Milestone | Size | Depends on | Covers | Mockup |
|---|---|---|---|---|---|
| M0 ✅ | Spike, decisions, sample data | 1 d | n/a | de-risks R1 | n/a |
| M1 ✅ | Provider layer and model list (workspace keys) | 2.5 d | M0 | R1, R2 | n/a |
| M2 ✅ | Change-set engine in `shared/` | 2 d | M0 (**parallel with M1**) | R4–R6 foundation | n/a |
| M3 ✅ | Assistant API | 2 d | M1, M2 | R4–R7 server side | n/a |
| M4 | Assistant panel and model picker in the builder | 3 d | M3 | R3–R6 → **first internal demo** | 13–15, 17 |
| M5 ✅ | Create a template with AI | 1.5 d | M4 | R7 | 16 |
| M6 ✅ | Provider settings: user keys, defaults, data sharing | 2.5 d | M1 (**can run in parallel with M4–M5**) | R1 for end users | 12 |
| M7 ✅ | Hardening, evaluations and release | 2 d | all | A1–A8 | n/a |
| | Buffer | 2 d | | | |
| | **Total** | **≈ 18.5 d** | | | |

**Two engineers:** backend track M1 → M3 → M6. Shared and web track M2 → M4 (against the fake provider until M3 lands) → M5. Both finish with M7. This takes about 10–11 working days.

### M0: Spike, decisions, sample data (1 d), ✅ done except your manual run
Rescoped by C2: the build environment uses **mocked responses only** (it has no internet access either), and real keys are checked by you.
- **Decisions recorded:** §0.1 and §10.
- **Wire format** (`shared/src/aiWire.ts`): the JSON Schema sent to providers, built from the shared rule catalogue and compatible with strict mode, plus a lenient zod parser and a structural check against a template (unknown keys, duplicate names, rules that don't fit the type, missing parameters, delimiters). M2 builds the full change set on top of it.
- **Sample data** (`fixtures/ai/`, C3): see its README.
- **Mocked responses** (`fixtures/ai/providers/<provider>/`): model lists, a successful answer, and error bodies (bad key, rate limit, unknown model, no credits, json_schema refused). They're synthetic, **shaped after each provider's public API docs**, and labelled `"synthetic": true`.
- **`npm run ai:smoke`** (`scripts/ai-smoke/`): for each provider it runs a key check, the model list, the 5 cases and error probes, then prints a markdown report.
  - `--mock` runs against a local mock of all three providers.
  - With keys in `.env` it calls the real APIs.
  - `--record` saves every real response (keys removed) to `fixtures/ai/providers/<provider>/recorded/` and the report to `fixtures/ai/providers/SPIKE_REPORT.md`.
- First drafts of M1 code, tested: error mapping (including Gemini's HTTP 400 for a bad key), Gemini's schema dialect, and the json_schema → json_object fallback.

**Done when:** ✅ the mock run passes 5/5 on all 3 providers and every error probe matches (43 new unit tests). ✅ **Your real-key runs:** Gemini and Groq passed (the smoke cases after the §0.3 fixes, then the M7 evaluation). M1's adapter tests then use the recordings where they exist.

**Your manual step** (about 5 minutes; costs a few cents at most):
```bash
# .env: set any of GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY (providers without a key are skipped)
npm run ai:smoke                          # real run, prints the report
npm run ai:smoke -- --record              # same, and saves recordings + SPIKE_REPORT.md for review
npm run ai:smoke -- --model groq=openai/gpt-oss-120b --only groq   # try another model
```
Things to check in the report:
- **Model in list ✓** for `gemini-3.5-flash` and `anthropic/claude-sonnet-4` (§0.2). Try the other two with `--model gemini=gemini-3.5-pro` and `--model gemini=gemini-3.5-flash-lite`.
- Is Claude Sonnet 4's output mode **tools**, and do its answers pass?
- Does Gemini really answer a bad key with HTTP 400?
- Does Groq refuse `json_schema` for `llama-3.3-70b-versatile`? The mock assumes it does.
- Does any answer end with `finish: MAX_TOKENS` or `length`? Gemini 2.5 "thinking" tokens count toward the output limit.

### M1: Provider layer and model list (2.5 d), R1–R2 ✅ done
Built in `server/src/ai/`:

| File | What it does |
|---|---|
| `http.ts` | The only code that calls providers. `fetch` is injected; 45 s timeout; cancellable. **One retry on 5xx or network errors, never on 4xx or timeouts.** Keeps only safe response headers. |
| `errors.ts` | `AiError` with 13 codes, the mapping from each provider's error shapes, and the plain message shown to users (screen 17). Provider text goes only to the log. |
| `providers/gemini.ts` | Native API with `responseSchema` converted to Gemini's dialect. Follows `nextPageToken`. Ignores "thought" parts. Flags `MAX_TOKENS` and safety blocks. |
| `providers/openaiCompatible.ts` | Groq and OpenRouter. json_schema → json_object fallback. **Tools mode** (forced `propose_template_changes` call) for Claude Sonnet 4. Handles OpenRouter's "error inside HTTP 200". |
| `catalog.ts` | Curated tags (§0.2), per-model temperature, the `AI_ALLOWED_MODELS` parser, and `curate()` (live list → picker groups, hidden counts, preselected model). |
| `service.ts` | Key resolution (workspace env keys; user keys in M6), lists cached 10 min (errors 30 s, refresh ≥ 30 s apart, concurrent requests share one fetch), a rejected key → `needs_attention`, and `generate()`. Provider errors are logged **with keys removed**. |
| `fake.ts` | `AI_FAKE=true`: all three providers faked in-process, built in code so it also works from the production bundle. Refused in production. |
| `routes.ts` | `GET /api/ai/providers`, `GET /api/ai/models[?refresh=1]`. Session required. **Not registered unless `AI_ENABLED=true`** (plain 404). |

Also in M1:
- Shared response types in `shared/src/api.ts`: `AiModelGroup`, `AiModel`, `AiErrorCode`, …
- Config with validation. Log redaction for credential headers and `apiKey`.
- The variables added to `docker-compose.yml` and `.env.example`.
- **`npm run ai:smoke` now drives these production adapters**, so your manual run tests the code that ships. Its defaults are the §0.2 models.

**Done when:** ✅
- 81 new API-project tests. Every line of `server/src/ai/` runs in the tests (100% statements, 95% branches).
- Adapter tests cover all three providers on the mocked responses: success, bad key (including Gemini's 400), 429 with and without retry-after, unknown model, no credits, json_schema refused → fallback, tools mode, truncation, safety blocks, 5xx retry, timeout, cancel, and model-list filtering and paging.
- The redaction tests **fail if scrubbing is removed** (checked by removing it).
- Route tests against PostgreSQL: 404 when disabled, 401 without a session, and keys never in responses or logs.
- 12 further tests check **your recorded real responses** and switch on automatically once you commit them.
- The production bundle, started with `AI_ENABLED=true AI_FAKE=true`, serves the curated lists. Production refuses `AI_FAKE`.

### M2: Change-set engine in `shared/` (2 d), R4–R6 ✅ done (built together with M3, as you asked)
- **`shared/src/templateChanges.ts`** (99.8% statements covered):
  - `normalizeWire`: fixes the two real-run mistakes (§0.3), with notes for the user.
  - `toChanges`: wire → strict `TemplateChange`, following column types through the answer.
  - `applyChanges`: all 7 operations. A change that can't apply is skipped with a reason and the rest still apply.
  - `checkTemplate`: only errors the change set *introduced* are blamed on it. Errors are matched by column key, so moved columns don't confuse it, with one message per field. The server passes RE2.
  - `diffTemplates`: added, changed and removed columns, rule changes, and moved columns (minimal set, via the longest increasing subsequence).
  - `needsConfirmation`: more than half the columns removed, or more than 20 changes to existing columns.
  - `evaluateAnswer`: the whole pipeline. Problems are numbered by the model's own change numbers, for the repair prompt.
- **`shared/src/aiPrompt.ts`**: the prompt, moved here from the smoke script. Rules for the §0.3 mistakes, a worked example on another template, at most 10 history messages, the repair message, and a **snapshot test**.
- **`src/lib/aiChanges.ts`** (builder bridge for M4): `applyToDraft` keeps untouched columns *as the same objects* (half-typed values survive). New columns keep the key the assistant gave them while their names are unchanged.
- The M0 structural check (`checkWireAnswer`) was removed. `evaluateAnswer` supersedes it, so there's one validator, not two.

**Done when:** ✅
- 57 new unit tests: every operation; a type change that drops rules; a rule on a new column; moving after a removed column (skipped); stale keys; a draft that already has errors (those aren't blamed); the worked example is itself valid; and **both real-run failures as regression tests**.

### M3: Assistant API (2 d) ✅ done
- **`POST /api/ai/template-assist`** (`server/src/ai/routes.ts`):
  - Session; owner check on `templateId`.
  - Loose draft validation (the builder's draft may be invalid, and the assistant can be asked to fix it).
  - **Our limit first** (decision C4), then `runAssist` (`server/src/ai/assist.ts`): prompt → model → normalise → apply → check (shared schema + RE2) → **one repair round**.
  - The provider call is **cancelled if the browser goes away**.
- **`POST /api/ai/requests/:id/outcome`**: what the user applied or discarded (own successful requests only).
- **Saving a template** accepts `aiRequestIds`. The server writes `template_versions.ai_assist` from the user's **own successful** requests, so it can't be forged. `GET /api/templates/:id` returns `aiAssist`.
- **Migration** `20261201000500_ai_assistant.sql` (all of §4.5, plus an `in_progress` outcome, `attempts`, `changes_discarded` and `finished_at`). Up, down and up tested. **19 new schema tests** (71 in total).
- **Rate limit:** the request row is inserted as `in_progress` *before* the provider call, under a per-user advisory lock, so the count is exact under concurrency. Every outcome counts, because errors cost quota too.
- **Sample rows** are sent only if `user_ai_settings.allow_sample_rows` is on (off by default; the switch arrives in M6), capped at 20 rows and 200 characters per cell. `sampleRowsSent` tells the UI the truth.
- The smoke test now runs **the same `runAssist` pipeline**, reports first try vs after repair, and shows the answers of failed cases.

**Done when:** ✅ 18 API tests against PostgreSQL with a scripted provider (stable across 8 runs):
- a valid answer; the real-run shapes fixed **without** a repair; an invalid answer **repaired** (the problems are in the second prompt); non-JSON repaired; invalid twice → **422** `ai_invalid_output`;
- provider 429 (with `Retry-After`), rejected key (**502**, never 401), timeout (504), not connected and unknown model (400), **cancel** when the browser leaves;
- **the 61st request in 30 minutes → 429 with the wait time**. In a burst of 10 with 55 already used, **exactly 5** succeed. Requests older than 30 minutes don't count;
- another user's template → **404**;
- **no CSV rows leave unless the setting is on** (A8), and then capped;
- outcomes; AI provenance on save (foreign and failed ids ignored).

### M4: Assistant panel and model picker (3 d), R3–R6 ✅ done (with M5 and M6, as you asked)
- **Builder** (`TemplateEditorPage`): **Rules | ✦ AI assistant** tabs, only when the server has AI on. The assistant stays mounted, so the conversation survives switching tabs.
- **Diff preview** (`DiffTable`, screen 14): while a suggestion is pending it replaces the editable table. NEW / CHANGED (old values struck through) / REMOVED rows, rule changes, moved columns. **Save is disabled** ("Apply or discard the suggestion first").
- **Apply** puts the suggestion in the draft (`applyToDraft`; untouched columns are kept exactly, including half-typed values). There's **one Undo step per Apply**, and ✦ marks the columns the assistant touched. **Save sends `aiRequestIds`**, so the version is recorded as AI-assisted.
- **`AssistantPanel`** (screens 13–15, 17):
  - model picker; welcome message with suggestion chips; the request sends the draft and the last 10 messages;
  - change cards in plain language, with tick boxes (a new column and its rules go together) and model warnings;
  - notes ("Adjusted: …") and a "repaired" line; typed **REMOVE** confirmation for large removals; stale suggestions ("Apply the other 2" / "Ask again");
  - "drafting… N s" with **Cancel** (the server cancels the provider call);
  - every error state: the provider's rate limit (retry countdown, one-click switch to another provider), key rejected (link to Settings), unusable answer, our own limit, not connected.
- **`ModelPicker`**: grouped by provider with key source, tags, context size, search, Recommended filter, hidden-model counts, Settings links for unconnected or failing providers, "Make this my default" and ↻ refresh. The last model used is remembered per user.

**Done when:** ✅
- UI tests (React Testing Library) for every state in screen 17 and apply → undo → apply → save.
- **Playwright e2e with the fake provider:** ask → preview → apply → Save as v2 → the new version has the column and `aiAssist`.
- Coverage thresholds still pass.
- Your Gemini run of the real pipeline passed all smoke cases.

### M5: Create a template with AI (1.5 d), R7 ✅ done
- **"✦ Create with AI"** on the Templates page, only when AI is on. The dialog has a description, an optional sample CSV, a model picker and a **"Sent to …" line that says exactly what leaves DataDesk**.
  - The sample CSV is parsed in the browser and capped at 5 MB. **Only its headers are sent**: the "first 20 rows" box is enabled only if Settings allows sample rows (the server checks again).
- The preview shows the suggested columns (type, required, matching file headers, rules), warnings and notes. You can **Regenerate**.
- **Open in builder** hands the unsaved draft, the conversation and the request id to the new-template builder, which opens on the assistant tab. **Create template** saves v1 as AI-assisted.

**Done when:** ✅
- e2e: description + `crm_leads_sample.csv` → open in builder → create → **upload the same CSV with the new template → headers map automatically → Passed**.
- UI tests check that rows are never sent unless both opt-ins are set.

### M6: Provider settings, user keys and data sharing (2.5 d), R1 ✅ done
- **Keys** (decision C1): stored **encrypted** (`keyCrypto.ts`). AES-256-GCM with a key derived by HKDF from `AI_KEYS_SECRET`. The ciphertext is **bound to its user and provider**, so it can't be decrypted if copied to another row. Each key also gets an **HMAC-SHA256 fingerprint** and its last 4 characters.
  - A key is **tested before it's saved**. A rejected key is refused at the field; one that can't be checked isn't saved; a rate-limited check still counts as valid.
  - Key resolution is **user key ▸ workspace key ▸ not connected**. Model lists are cached per key, so users never share a list.
  - A key rejected later (test, models or assist) is flagged **needs attention** in Settings and in the picker. A key that can't be decrypted (secret changed) is flagged too, and the workspace key takes over.
  - Without `AI_KEYS_SECRET`, personal keys are off: the UI hides the field and explains why.
- **Endpoints:** `PUT/DELETE /api/ai/providers/:p/key`, `POST …/test` (the result is data), `GET/PUT /api/ai/settings`, `GET /api/ai/usage`. Requests record `key_source` and the key's **fingerprint** (never the key).
- **Settings page** (`/settings/ai`, a **Settings** tab when AI is on):
  - provider cards: status, last 4, Test & save, Test connection, Replace, Remove (with confirmation);
  - assistant default (picker, or "use the recommended model");
  - **sample rows switch (off by default)** and what is sent;
  - usage this month, and the **60 per 30 min** window.

**Done when:** ✅ API tests show:
- the key is stored only as ciphertext + fingerprint (checked in the DB);
- it never appears in responses or logs;
- re-saving is recognised by fingerprint; a wrong key is refused; an unreachable provider means not saved;
- deleting falls back to the workspace key; other users can't see or delete it;
- a revoked key is flagged.

The UI covers every card state, and the e2e saves, rejects and removes a key.

### M7: Hardening, evaluations and release (2 d), A1–A8 ✅ done
- **Fix from your real-key testing:** in `AssistantPanel`, two expression-bodied `useEffect`s returned a value to React (`scrollIntoView()`'s result), which logged an error in the console.
  - Both now use block bodies with a null check, and scroll with `block: 'nearest'`.
  - A regression test makes `scrollIntoView` and `onPreview` return values, and **fails on the old code** (checked).
- **Evaluation** (`npm run ai:eval`):
  - 25 cases (`fixtures/ai/eval-cases.json`), including out-of-scope and **3 prompt-injection cases** (in the request, and hidden in CSV headers and cells). New `max` expectations, e.g. "removes nothing".
  - Every curated model per provider goes through the real pipeline, with a per-model table (first try, after repair, median latency).
  - **The command fails if a Recommended model is below 90%.** `-- --mock` checks the machinery without keys.
- **Security review:**
  - `security.test.ts` now covers all 9 AI endpoints (401 without a session; another user's suggestion, template and key → 404; their settings and usage never shown).
  - `scripts/csp.test.ts`: the CSP keeps `connect-src 'self'` and names no provider.
  - A UI test checks that model text containing HTML is shown as text.
  - API tests start with the AI off and no keys, whatever the developer's `.env` says (reproduced as a real risk once `.env.example` turned the AI on).
- **Release config:** `AI_ENABLED=true` in `docker-compose.yml` and `.env.example`, plus `AI_KEYS_SECRET` documented. The code default stays off.
- **Docs:**
  - `RELEASE_NOTES.md` (v0.2.0), a README section, and `docs/TEST_REPORT.md`: totals, coverage with screenshots, acceptance criteria → tests, the Playwright report, evaluation, security review, and defects found.
  - All **25 e2e screenshots** regenerated by the tests. The older ones now show the Settings tab, as in the release config.

**Done when:** ✅
- All suites pass: unit 226, UI 143, API 221 (+12 waiting for recordings), schema 71, e2e 11 = **672**.
- Coverage: 98.7% / 93.7% (gate 95/90); server AI code 99.4%.
- A1–A8 are each linked to tests (test report §3).
- ✅ **Real-key evaluation:** run by you against real Gemini and Groq models, and it passed.

## 6. Testing strategy

| Layer | What | How |
|---|---|---|
| Unit (`shared/`) | change set, apply, diff, guard, prompt snapshot | Vitest, as the existing `rules.test.ts` |
| Provider adapters | request shape, parsing, error mapping | **mocked responses** (C2): synthetic fixtures now, replaced by your recorded real responses when available, with an injected `fetch`. **No network in CI** |
| API | assist flow, repair, limits, keys, privacy (A5–A8) | real PostgreSQL and the **fake provider**, as the existing `test:api` |
| UI | picker, panel, every state, create dialog, settings | React Testing Library in jsdom. Coverage gates unchanged |
| e2e | A2, A4 | Playwright with `AI_FAKE=true` and the real worker |
| Real providers (**manual, by you**, C2) | do the real APIs behave like the mocks, and do the models give valid change sets? | `npm run ai:smoke -- --record` (M0), `npm run ai:eval` (M7). Results decide the "Recommended" tags |

## 7. Security and privacy checklist
- Keys: server-only. User keys are AES-256-GCM encrypted at rest, with an HMAC-SHA256 fingerprint for identification. Only the last 4 characters are shown, and keys are never in responses or logs. Workspace keys live only in env.
- Fixed provider base URLs, so no SSRF. No custom endpoints in this phase.
- The model has **no tools and no data access**. It only returns a change set, which is validated and then reviewed by a human before it touches the draft. A prompt injection can only produce a *suggestion*.
- Large removals need typed confirmation. Saving is still a separate, explicit action that creates a new, immutable version.
- Model text is shown as plain text (no HTML rendering), so the model can't inject HTML or scripts (XSS).
- Data minimisation: template definitions by default. Headers only with a sample. Rows only with two opt-ins (setting + per-file box), capped at 20 rows and 200 characters per cell.
- Rate limit of 60 requests per user per 30 minutes, checked before the provider call, and a timeout per request. Usage is visible to the user. An operator allowlist controls which models are usable.

## 8. Out of scope (candidates for later)
AI fixing data in uploads · AI header matching during upload · AI rules for uploads without a template (screen 07) · streaming
answers · **storing conversations (next release phase, C5)** · custom OpenAI-compatible or self-hosted endpoints (e.g. Ollama, which needs an SSRF design) · team-shared
keys (there are no teams yet) · cost/price display for each request.

## 9. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Providers differ in structured-output support (schema subsets, models without JSON mode) | Invalid answers, a model that seems "broken" | Simple wire schema + zod + one repair round. Hide models without support. Check in M0, measure in M7 |
| Model lists change often (models renamed or retired) | Saved default model disappears | Live list. A missing default falls back to the provider's "Recommended" model with a notice |
| Cost of workspace keys | Unexpected spend | 60 requests per user per 30 minutes, output-token cap, `AI_ALLOWED_MODELS`, usage view. Daily cap in §10 Q6 |
| The model suggests plausible but wrong rules (e.g. guessed allowed values) | Bad templates | Diff review, uncertainty warnings (screen 16), nothing saved without the user. Templates are versioned, so mistakes can be rolled back |
| Prompt injection via CSV headers or descriptions | Destructive suggestion | Data framing in the prompt, destructive-change guard, human apply, an eval case |
| Free tiers of providers rate-limit hard (429) | Poor first experience | Clear 429 message with retry-after and one-click switch to another connected model (17c) |
| Lockfile portability (see README) | CI breaks on other platforms | No new native or SDK dependencies. Run `check:lockfile` in every milestone |

## 10. Questions and answers

| # | Question | Answer | Effect on plan |
|---|---|---|---|
| Q1 | Whose API keys? | ✔ **Env keys (also for testing) + user keys stored in the backend** (C1). Stored keys are encrypted, with a keyed-hash fingerprint | None (M6 as planned) |
| Q2 | May sample rows be sent to providers? | ✔ Opt-in as proposed. **Sample data files are provided for testing** (C3) | None |
| Q3 | Model list | Recommendation applied: live list + capability filter + curated tags + optional allowlist | None |
| Q4 | Keep conversations? | ✔ **Not now. Next release phase** (C5) | None |
| Q5 | "Create with AI" on the upload screen too? | Recommendation applied: later | None |
| Q6 | Budget guardrails | ✔ **60 requests per user per 30 minutes** (C4) | Config names changed (§4.7) |
| Q7 | Default model per provider | ✔ **Gemini and OpenRouter chosen by you (§0.2).** Groq stays `llama-3.3-70b-versatile` until the real run says otherwise | `catalog.ts` |
| Q8 | *(new)* Is encryption + fingerprint acceptable for "hashing"? (§0.1) | ✔ **Yes: keys are encrypted with `AI_KEYS_SECRET`** (confirmed at release). Documented in the README | None |

## 11. Progress log

\* Times come from the build sandbox clock (as in `PLAN.md`). Treat them as a lower bound.

| Milestone | Started | Finished | Took | Size | Notes |
|---|---|---|---|---|---|
| M0 Spike, decisions, sample data | 06:55:30 | 07:03:00 | ~8 min* | 1 d | Decisions C1–C5 recorded. The wire format, sample data, mocked provider responses and `npm run ai:smoke` are built; mock run 5/5 × 3 providers. 43 new unit tests; typecheck clean. Found and fixed: duplicate column names slipped past the structural check; the invalid-key probe overwrote the model-list recording. **Open: your real-key run (Q7, Q8).** |
| M1 Provider layer and model list | 07:37:06 | 07:45:30 | ~8 min* | 2.5 d | Your model choices (§0.2) in `catalog.ts`. Tools mode added so Claude Sonnet 4 isn't hidden. 81 new API tests (100% statements on `server/src/ai/`), 0 regressions; the smoke test now uses the production adapters. Found and fixed: a weak test (key change) removed, to be redone in M6 where keys can change. Pre-existing: `npm ci` doesn't install argon2's Linux binary (lockfile), so API tests need `npm i --no-save @node-rs/argon2-linux-x64-gnu@2.2.1` until the lockfile is fixed. **Open: your real-key run.** |
| M2 Change-set engine (with M3, as one milestone) | 08:47:28 | 09:07:03 | ~20 min* | 2 d | §0.3 findings fixed (prompt rules + example, normalisation, repair round). 57 new unit tests; both real-run failures are regression tests. Found and fixed during the build: duplicate error messages per field; the template-name error is now blamed on the right change. |
| M3 Assistant API | (with M2) | | | 2 d | 18 API tests + 19 schema tests; all suites green (304 unit/UI, 190 API, 71 schema). Found and fixed: a browser leaving before the cancel listener was attached would not cancel the provider call; the fake provider couldn't imitate non-JSON text. Infra: the UI test timeout was raised to 15 s (coverage runs on 4 cores were hitting 5 s). Linux argon2 lockfile fix (§0.3). |
| M4 Assistant panel (M4–M6 as one milestone) | 09:40:35 | 10:03:06 | ~23 min* | 3 d | Builder tabs, diff preview, Apply/Undo, every screen-17 state, model picker. Checked in a real browser before the tests (found and fixed: the model popover was clipped by the side panel; the diff table's rules column was too narrow). Found by tests and fixed: a card described changes made by *other* changes to the same column; the retry countdown started one second high; the test harness's fetch ignored aborts. |
| M5 Create with AI | (with M4) | | | 1.5 d | Dialog + hand-off to the builder; e2e creates a template from the sample CSV and uploads that CSV with it (Passed). Found and fixed: the fake assistant typed "Country" as an integer (matched "count"). |
| M6 Provider settings | (with M4) | | | 2.5 d | Encrypted personal keys + fingerprint, per-user key resolution, settings, usage. Totals: **unit+UI 362, API 220 (+12 waiting for recordings), schema 71, e2e 11** (3 new); coverage 98.6% / 93.2%. Existing tests that counted *all* requests now count the request they are about (the builder and top bar check whether AI is on). |
| M7 Hardening, evaluations, release v0.2.0 | 11:18:50 | 11:25:45 | ~7 min* | 2 d | Your real-key finding fixed (effects returning values to React) with a regression test proven to fail on the old code. Evaluation (25 cases, 90% bar), security review (9 AI endpoints in the ownership test, CSP guard, HTML-as-text), release config, release notes, test report with coverage screenshots and the Playwright report, all 25 e2e screenshots regenerated. Found and fixed: `.env` AI settings leaking into API tests. |
