# DataDesk: CSV uploader with templates and rules

Define CSV templates (columns, types, rules), upload files against them (or set up columns and rules on
the fly), and get every problem back: on screen, in an error report, and in a corrected file in your
template's format. Files are validated in the background, and the uploads list shows each file's status live.

**New in v0.2.0: an AI template assistant** (Gemini, Groq, OpenRouter) that suggests changes to a template, or creates one
from a description and a sample CSV. You review every suggestion as a diff before anything changes ([see below](#ai-template-assistant)).

**Release:** v0.2.0. See [`RELEASE_NOTES.md`](RELEASE_NOTES.md) · [test and coverage report](docs/TEST_REPORT.md) · [screenshots of every tested flow](docs/screenshots/README.md)

## Run it (Docker, production build)
```bash
cp .env.example .env            # set POSTGRES_PASSWORD, and the same password in DATABASE_URL
npm run docker:up               # Postgres, migrations, API, background worker, web
open http://localhost:8000      # sign up, create a template, upload a CSV
```
Optional: `npm run docker:seed` loads demo data (its demo user has no usable password; sign up instead).

## Develop
```bash
cp .env.example .env
npm install
npm run db:up                   # Postgres in Docker + migrations (or any PostgreSQL 16, then npm run db:migrate)
npm run dev:all                 # API :3000, worker, UI :5173 (proxies /api), all with live reload
```

| Area | Command | What it does |
|---|---|---|
| Dev | `npm run dev:all` | API, worker and UI together (or `dev:api`, `dev:worker`, `dev:ui`) |
| Database | `npm run db:up` / `db:down` | start Postgres in Docker and apply migrations / stop it (data kept) |
| | `npm run db:migrate` / `db:rollback` / `db:status` | apply / undo the last / list migrations (dbmate) |
| | `npm run db:seed` / `db:test` | load the demo data / run the database schema tests |
| | `npm run db:reset` | **dev only:** drop, recreate, migrate, seed (refuses production and non-local hosts) |
| Docker | `npm run docker:up` / `docker:down` / `docker:logs` | start / stop / follow the full stack |
| | `npm run docker:reset` | **deletes all Docker data**, then rebuilds |
| Quality | `npm test` | unit + UI component tests (rules, parsing, validation, every page and component in jsdom) |
| | `npm run coverage` | the same, with a coverage report in `coverage/` (fails below 95% statements / 90% branches) |
| | `npm run test:api` | API + worker tests against the database in `DATABASE_URL` |
| | `npm run e2e` | end-to-end browser tests; **installs Playwright's browser on first run** (see below) |
| | `npm run e2e:screenshots` | same, and refreshes `docs/screenshots/` |
| | `npm run typecheck` / `build` | type checks (web, server, e2e) / production build of web and server |
| | `npm run check:lockfile` | verifies `package-lock.json` lists every platform-specific binary (also part of `npm test`) |
| AI | `AI_ENABLED=true AI_FAKE=true npm run dev:all` | the app with the assistant on fake providers (no keys needed) |
| | `npm run ai:eval` | 25-case evaluation of every curated model with the keys in `.env` (`-- --mock` without keys); enforces the Recommended bar |
| | `npm run ai:smoke` | checks Gemini / Groq / OpenRouter with the keys in `.env`; `-- --mock` uses local mock providers, `-- --record` saves the responses ([plan](docs/AI_ASSISTANT_PLAN.md) M0) |

**About `package-lock.json`:** Vite (via Rollup), esbuild, argon2 and dbmate download a native binary for
your OS as an *optional* dependency. Only regenerate the lockfile with access to the public npm registry;
otherwise npm silently drops the other platforms and `npm ci` fails elsewhere with
`Cannot find module @rollup/rollup-<platform>`. `npm test` checks for this.

**Linux (and Docker, Windows, Intel Macs): argon2 fixed.** The lockfile used to list only argon2's Apple Silicon
binary, so `npm ci` worked on M-series Macs but installed no argon2 binary anywhere else. The API then failed at start-up
with `Cannot find native binding`. The 12 missing platform entries have been added with their registry integrity hashes,
and `npm ci` on Linux now installs `@node-rs/argon2-linux-x64-gnu` (verified). If a lockfile regenerated elsewhere
loses them again, `npm test` fails on the lockfile check. As a stop-gap on a Linux machine:
`npm i --no-save @node-rs/argon2-linux-x64-gnu@2.2.1` (Alpine: `-linux-x64-musl`, ARM: `-linux-arm64-gnu`).

## End-to-end tests
Real browser (Playwright + Chromium) → UI → API → PostgreSQL, with the real background worker.

**Prerequisites:** a `.env` file and a running PostgreSQL (`npm run db:up`). That's all: `npm run e2e` takes care of the rest.

**Playwright's browser is not installed by `npm install`.** The `@playwright/test` package is a normal dev
dependency, but Chromium itself is a separate ~150 MB download (`npx playwright install chromium`). Run
directly, `npx playwright test` fails on a fresh machine with *"Executable doesn't exist … run npx playwright
install"*. `npm run e2e` (`scripts/e2e.mjs`) checks first and fixes what it can:

| Check | If it's missing |
|---|---|
| `@playwright/test` package | runs `npm install` |
| Chromium for Playwright | runs `npx playwright install chromium` (needs internet; once per machine and Playwright version) |
| `.env` file | stops and shows how to create it |
| Database reachable and migrated | applies pending migrations; if Postgres isn't running, stops and says `npm run db:up` |

Then it runs the tests. Extra arguments go straight to Playwright:
```bash
npm run e2e                              # all specs (the API and UI dev servers are started for you)
npm run e2e -- e2e/d1-login.spec.ts      # one spec
npm run e2e -- --headed                  # watch the browser
npm run e2e -- --ui                      # Playwright's interactive runner
npm run e2e:screenshots                  # also refresh docs/screenshots/
```
Behind a proxy, or on Linux without the browser's system libraries: `npx playwright install chromium`
(with `HTTPS_PROXY` set) or `sudo npx playwright install-deps chromium`. In CI, `npx playwright install --with-deps chromium`.

## AI template assistant
- **Where:** the **✦ AI assistant** tab in the template builder, **✦ Create with AI** on the Templates page, and **Settings → AI providers**.
- **Providers:** Gemini, Groq and OpenRouter. A provider is connected by a **workspace key** in the environment (`GEMINI_API_KEY`,
  `GROQ_API_KEY`, `OPENROUTER_API_KEY`) or by a user's **own key** saved in Settings. User keys are encrypted with `AI_KEYS_SECRET`
  (`openssl rand -base64 32`) and stored with a fingerprint; only the last 4 characters are ever shown. Models come from each
  provider's live list. The curated tags are in `server/src/ai/catalog.ts`; `AI_ALLOWED_MODELS` restricts them.
- **Safety:** the AI only *suggests* a change set. It's checked with the same rules as saving, shown as a diff, and applied only when
  the user clicks Apply. Saving is still a separate step that creates a new version. The browser never calls a provider.
- **Privacy:** the template definition is sent, never upload data. Sample CSV rows only go if allowed in Settings **and** ticked for that file.
  Prompts and answers are not stored.
- **Limits:** 60 assistant requests per user per 30 minutes (`AI_MAX_REQUESTS_PER_WINDOW`, `AI_RATE_WINDOW_MINUTES`), 45 s per request.
- **On/off:** `AI_ENABLED` (true in the release config). Local development without keys: `AI_FAKE=true` (refused in production).

### How API keys are stored (decision, v0.2.0)
**Decision:** users' own provider keys are **encrypted with `AI_KEYS_SECRET`**, not stored as a hash. A keyed **hash (fingerprint)** is
stored next to each key to identify it. Confirmed by the product owner for this release.

**Why not hashing alone?** A hash can't be reversed, and DataDesk must send the *original* key to Gemini, Groq or OpenRouter
on every request. A key stored only as a hash could never be used. So each key is stored in two ways:

| Stored | How | Used for |
|---|---|---|
| **Encrypted key** (`ai_provider_keys.key_ciphertext`, `key_iv`, `key_tag`) | AES-256-GCM with a key derived from `AI_KEYS_SECRET` (HKDF-SHA256). A fresh random IV on every save. The ciphertext is bound to its user and provider, so a ciphertext copied to another row can't be decrypted | calling the provider; decrypted in memory for that request only |
| **Fingerprint** (`key_fingerprint`, also on each `ai_requests` row) | HMAC-SHA256 with a second key derived from `AI_KEYS_SECRET` | recognising the same key saved again, and recording *which* key served a request without storing the key |
| **Last 4 characters** (`key_last4`) | plain | what Settings shows, e.g. `••••••••9f2c` |

- A key is **tested with the provider before it's saved**. It's never returned by the API or written to logs (redaction plus scrubbing, both tested).
  Workspace keys (`GEMINI_API_KEY`, …) stay in the environment and are never put in the database.
- **Operating `AI_KEYS_SECRET`:**
  - Generate it with `openssl rand -base64 32` (32 random bytes, base64; other values are refused at start-up).
  - Keep it in your secret store or environment, **never in the database or its backups**, so a database leak alone exposes no keys.
  - If the secret is lost or changed, saved keys can't be decrypted any more. Settings then flags them *Needs attention*, the
    workspace key (if any) takes over, and users save their keys again.
  - `key_version` is in place for a future rotation to a second secret; rotation isn't automated yet.
- **Without `AI_KEYS_SECRET`**, users can't save their own keys (Settings explains why). Workspace keys still work.

## How it works
```
browser ──(pre-check: shared/ rules)──► POST /api/uploads ──► uploads row "queued" + file (one transaction)
                                                                    │
               results page / list poll ◄── status + issues ◄── worker: claim (SKIP LOCKED) → validate (same shared/ code) → save
```
- `shared/` holds the rules engine and file validation, used by **both** the browser pre-check and the worker, so they always agree.
- The queue is the `uploads` table. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, so any number can run, and results are written in one transaction.
- Templates are versioned: every save creates an immutable version, and each upload records the exact version and column mapping it was checked with.

## Repository layout
```
src/        React web app                  shared/   rules, parsing, validation (web + worker)
server/     Fastify API + worker           db/       migrations, seed, schema tests
e2e/        Playwright end-to-end tests    fixtures/ reference CSV files used by the tests
docker/     Dockerfiles, nginx config      docs/     plan, database design, mockups, screenshots
```

## Documentation
- [`docs/PLAN.md`](docs/PLAN.md): scope, decisions, milestones and the progress log
- [`docs/DATABASE.md`](docs/DATABASE.md): schema, ERD, worker protocol, limits
- [`docs/AI_ASSISTANT_PLAN.md`](docs/AI_ASSISTANT_PLAN.md): AI template assistant (Gemini, Groq, OpenRouter), decisions, milestones · [mockups 12–17](docs/mockups/ai-assistant-mockups.html)
- [`docs/TEST_REPORT.md`](docs/TEST_REPORT.md): test totals, coverage (with screenshots), acceptance criteria → tests, e2e report, AI evaluation, security review
- [`docs/COMPETITOR_ANALYSIS.md`](docs/COMPETITOR_ANALYSIS.md) · [`docs/mockups/`](docs/mockups/mockups.html) · [`docs/screenshots/`](docs/screenshots/README.md)
