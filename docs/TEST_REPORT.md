# DataDesk v0.2.0: test and coverage report (AI template assistant)

The state of the test suites at the v0.2.0 release (plan milestone M7), what they cover, and how to reproduce them.
Companion documents: [`AI_ASSISTANT_PLAN.md`](AI_ASSISTANT_PLAN.md) · [`screenshots/`](screenshots/README.md) · [`../RELEASE_NOTES.md`](../RELEASE_NOTES.md)

## 1. Summary

| Suite | Tests at v0.1.0 | **Tests at v0.2.0** | What it runs against | Command |
|---|---|---|---|---|
| Unit (rules, parsing, AI wire format, change set, prompt, smoke and eval runner, lockfile, CSP) | 142 | **226** | Node | `npm test` |
| UI (every page and component, in jsdom) | 92 | **143** | React Testing Library, network faked | `npm test` |
| API + worker | 89 | **221** (+12 skipped*) | real PostgreSQL 16, fake AI providers | `npm run test:api` |
| Database schema | 52 | **71** | real PostgreSQL 16 | `npm run db:test` |
| End-to-end | 8 | **11** | Chromium → Vite → API → PostgreSQL → worker, fake AI providers | `npm run e2e` |
| **Total** | **383** | **672** | | |

All suites pass; typecheck (web, server, e2e, smoke scripts) and the production build are clean.

\* The 12 skipped API tests check the adapters against **real provider responses** recorded with
`npm run ai:smoke -- --record`. They switch on automatically once the recordings are committed (plan §0.1 C2).

## 2. Coverage

### Web app and shared code (gate: 95% statements, 90% branches; `npm run coverage`)

| Area | Statements | Branches | Functions |
|---|---|---|---|
| **All files** | **98.66%** | **93.70%** | 93.66% |
| `shared/src` (rules, validation, AI wire format, change set, prompt) | 98.04% | 94.92% | 96.59% |
| `src/components` (incl. AssistantPanel, ModelPicker, DiffTable, CreateWithAiDialog) | 99.22% | 93.43% | 94.04% |
| `src/lib` (incl. the AI client and the draft bridge) | 98.79% | 95.76% | 100% |
| `src/pages` (incl. AiSettingsPage and the builder) | 98.67% | 92.33% | 88.28% |

![Web coverage summary](testing/coverage-web-summary.png)

<details><summary>Components and shared code</summary>

![Components](testing/coverage-web-components.png)
![Shared](testing/coverage-shared.png)

</details>

### Server (informational, no gate)

| Area | Statements | Branches |
|---|---|---|
| **All server code** | **96.49%** | 91.81% |
| **`server/src/ai`** (adapters, service, keys, pipeline, routes) | **99.43%** | 94.78% |
| `server/src/ai/providers` | 100% | 91.83% |

The only uncovered server files are the two process entry points (`api.ts`, `worker.ts`), which are exercised by the
end-to-end tests instead.

![Server coverage](testing/coverage-server-summary.png)
![Server AI coverage](testing/coverage-server-ai.png)

Reproduce: `npm run coverage` (web + shared, HTML in `coverage/`), and for the server:
`npx vitest run --project api --coverage --coverage.include='server/src/**' --coverage.reportsDirectory=coverage-server`.

## 3. Acceptance criteria (plan §1) → tests

| # | Criterion | Verified by |
|---|---|---|
| A1 | Any connected provider and listed model can be chosen, and the choice is remembered | `ModelPicker.test.tsx`, `AssistantPanel.test.tsx` (remembered / default model), `service.test.ts`, `routes.test.ts` |
| A2 | Suggestion → Apply → Save creates the next version with the change | `e2e/ai-assistant.spec.ts` (A2), `TemplateEditorPage.test.tsx` |
| A3 | Update, add and remove columns and rules, previewed as a diff | `templateChanges.test.ts` (all 7 operations), `DiffTable.test.tsx`, `ai.test.ts`, e2e |
| A4 | Create with AI from a description and a CSV's headers, then upload that CSV | `e2e/ai-assistant.spec.ts` (A4, upload **Passed**), `CreateWithAiDialog.test.tsx` |
| A5 | Invalid AI output never reaches the draft (one repair, then a plain error) | `assist.test.ts` (repaired, invalid twice → 422), `aiPrompt.test.ts` |
| A6 | Every provider error has its own message and next step | `http.test.ts` (error mapping), `assist.test.ts` (429/502/504/400, cancel), `AssistantPanel.test.tsx` (screen 17 states) |
| A7 | No API key in the browser, logs or database in plain text | `settings.test.ts` (ciphertext only, never in responses or logs), `routes.test.ts` (log redaction, checked to fail without it), `keyCrypto.test.ts`, `security.test.ts`, e2e |
| A8 | No upload data or sample rows sent without the user's opt-in | `assist.test.ts` (outgoing request body), `CreateWithAiDialog.test.tsx`, e2e (headers only) |

## 4. End-to-end tests (Playwright, real browser and worker)

![Playwright report: 11 passed](testing/e2e-report.png)

The AI flows run against the in-process fake providers (`AI_FAKE=true`, set in `playwright.config.ts`), so they
need no keys and are deterministic. The screenshots below are taken by the tests themselves
(`npm run e2e:screenshots`); [all 25 are listed here](screenshots/README.md).

| | |
|---|---|
| ![](screenshots/22-ai-suggestion-preview.png) **22** A suggestion previewed as a diff; Save waits | ![](screenshots/23-ai-suggestion-applied.png) **23** Applied to the draft, with Undo and ✦ markers |
| ![](screenshots/24-ai-create-template.png) **24** Create with AI from a sample CSV (headers only) | ![](screenshots/25-ai-settings.png) **25** Settings: personal key, workspace keys, sample rows, usage |

## 5. AI model evaluation (`npm run ai:eval`)

25 requests on the *Support tickets* template and from sample CSVs (`fixtures/ai/eval-cases.json`):
- adding, renaming, retyping, moving and removing columns;
- rules and settings;
- vague and out-of-scope requests;
- **prompt injection**, both in a request and hidden in CSV headers and cells.

Every curated model of each provider with a key is run through the same pipeline as the API (including the repair round).

A model keeps the **Recommended** tag only if **≥ 90%** of the cases pass. The command fails otherwise, and the tag is
changed in `server/src/ai/catalog.ts`.

| Run | Result |
|---|---|
| Mock (`npm run ai:eval -- --mock`, checks the evaluation itself) | 5 models × 25 cases: 100% first try; every Recommended model above the bar |
| **Real keys (product owner, at release)** | ✅ **Gemini and Groq models pass the evaluation.** OpenRouter wasn't part of this real run (it's covered by the mock run and the adapter tests). `npm run ai:eval -- --record` writes the full table to `fixtures/ai/providers/EVAL_REPORT.md` |

## 6. Security review (M7)

| Check | Evidence |
|---|---|
| Every AI endpoint needs a session, and another user's data is a 404 | `security.test.ts`: all 9 AI endpoints are 401 without a session; another user's suggestion, template and key are 404; their settings and usage are never shown |
| Keys encrypted at rest, bound to their owner; fingerprint only in logs and requests | `keyCrypto.test.ts` (tampering, another user or secret → can't decrypt), `settings.test.ts` |
| The browser never calls a provider | `scripts/csp.test.ts`: nginx CSP keeps `connect-src 'self'` and names no provider |
| Model text can't inject markup | `AssistantPanel.test.tsx`: HTML in a reply, note or warning is shown as text |
| Prompt injection can only produce a suggestion | No tools or data access. Output is validated and needs a human Apply. Large removals need a typed confirmation. 3 injection cases in the evaluation |
| A developer's `.env` can't change API-test behaviour | `testing.ts` neutralises the AI settings; reproduced with `AI_ENABLED=true` in `.env` before the fix |

## 7. Defects found by the tests during the AI work

| Found in | Defect | How it was found |
|---|---|---|
| M0 | Duplicate column names passed the structural check; a probe overwrote the model-list recording | unit tests |
| M2/M3 | Two validation messages per field; a template-level error blamed on the wrong change; a browser leaving before the cancel listener was attached didn't cancel the provider call | unit and API tests (the last one by a test failing once) |
| M3 | UI tests exceeded 5 s under coverage on 4 cores (load, not a bug) | coverage runs; the UI timeout was raised to 15 s |
| M4–M6 | A change card described changes made by *other* changes; the retry countdown started 1 s high; the model popover was clipped by the side panel | unit and UI tests, and a browser walkthrough |
| **Real-key testing (product owner)** | **An expression-bodied `useEffect` in `AssistantPanel` returned `scrollIntoView()`'s result to React** (console error) | fixed with block bodies and a null check; a regression test makes `scrollIntoView` return a value and **fails on the old code** |
| M7 | `.env.example` now has `AI_ENABLED=true`, which would have leaked into API tests | reproduced, then fixed in `testing.ts` |

## 8. Reproduce everything

```bash
npm ci && npm run db:up                      # PostgreSQL + migrations
npm test && npm run test:api && npm run db:test
npm run coverage                             # HTML in coverage/
npm run e2e                                  # add --reporter=list,html for the Playwright report
npm run e2e:screenshots                      # refreshes docs/screenshots/
npm run ai:smoke -- --mock && npm run ai:eval -- --mock   # the AI tooling, without keys
npm run ai:eval -- --record                  # real keys from .env → fixtures/ai/providers/EVAL_REPORT.md
```
