# HAMZOOH QA & Testing Guide

> This document explains the automated testing framework, the regression suite and the rules that keep tests trustworthy. Last reviewed: 2026-12-23.

## 1. Test strategy

| Tier | Command | What it covers | Browser/DB needed | Typical time |
| --- | --- | --- | --- | --- |
| Lint + static architecture checks | `npm run lint` | JS syntax (`node --check`), JSON parse, relative imports resolve, no circular imports in `lib/`, no duplicate Express routes | Node only | ~3 s |
| API contract inventory check | `npm run docs:api:check` | Fails if `docs/API_INVENTORY.md` is not regenerated after route changes | Node only | <1 s |
| Unit tests | `npm run test:unit` | Pure logic, parsers, scoring, store helpers, new logo/Avature/data legit tests + 2 frontend pure tests | Node only | ~2 s |
| Integration tests | `npm run test:integration` | Feed pipeline, company import, job discovery, campaign/auto-apply/apply safety, LinkedIn guards, RAG engine, admin route modules | Node only, temp files/mocks | ~16 s |
| API smoke tests | `npm run test:api` | Spawns real `server.js` with isolated temp `JOBS_FILE`, checks read contracts, validation errors, SSRF/link guards, admin 401, JSON 404, static HTML, no data mutation | Node only | ~2 s |
| Frontend pure tests | `npm run test:frontend` | `JobAnalyzerModal.helpers.test.js`, `jobTitle.test.js` (included in unit too) | Node only | ~1 s |
| Browser E2E | `npm run test:e2e` | 11 Chrome tests that load the real `extension/filler.js` into mock application forms and verify filling, review overlay, approval gate and submission | Chrome/Chromium (skips if no browser) | ~5 min |
| Full regression | `npm test` (runs `scripts/run-tests.mjs regression`) | All non-browser backend + frontend test files discovered automatically | Node only | ~20 s |
| Frontend build | `npm run build:frontend` | Vite production build of `landing-page/` (compile/import check for all JSX) | Node only | ~5 s |
| Related tests | `npm run test:related` or `npm run test:related -- <file>` | Selects tests affected by changed files using the import graph + explicit UI/data mappings; falls back to full suite for unmapped/shared code | Node only | varies |
| One-command local gate | `npm run verify` | lint + API inventory check + full regression + E2E + frontend build | Chrome for E2E | ~5–6 min |

**Complete regression suite definition**: unit + integration + API + frontend pure tests (the files `npm test` runs) **plus** browser E2E for extension changes. CI runs each tier as a separate blocking step and finishes with `npm test` and the frontend build.

## 2. Test files and ownership

Backend (`test/*.test.js`, 33 files — auto-discovered, no list to maintain):
- **New in this QA layer**
  - `test/avature.test.js` — Avature job-detail detection, Harman page parsing, location prettifying, structured `jobDetails`, heading formatting, split-span word repair.
  - `test/company-logo.test.js` — ATS/logo rejection, domain guessing from name, logo source ordering, root domain/candidate domains, HTML logo extraction, empty-input no-network resolver contract.
  - `test/data-integrity.test.js` — `data/jobs.json` required fields/uniqueness/valid URLs, other JSON store top-level shapes, atomic store roundtrip + corrupt-file tolerance, link normalizer stability.
  - `test/api-smoke.test.js` — boots the actual server with `HAMZOOH_TEST_MODE`, a free port, isolated jobs file and disabled schedulers; asserts response contracts and ensures validation calls do not write job data.
- **Previously omitted, now included in `npm test`**
  - `test/company-domain.test.js`
  - `landing-page/src/components/JobAnalyzerModal.helpers.test.js`
  - `landing-page/src/components/jobTitle.test.js`
- **Previously omitted, now runnable as E2E and in CI**
  - `test/filler-browser.test.js` — 11 browser tests. Fixed 3 latent failures caused by consent/terms checkboxes not being filled (root cause fixed in `extension/filler.js`; the existing browser tests are the regression tests). Browser path includes `CHROME_PATH`, Linux Chrome/Chromium paths and Windows Chrome/Edge paths; test skips with a clear reason if no browser is present.
- Existing unit/integration/regression files: `ai-failure`, `apply-intelligence`, `apply-safety`, `ats-score`, `auto-apply-autonomous`, `auto-apply-form`, `auto-apply-narrative`, `background-jobs`, `campaign-attention`, `company-import`, `css-scope`, `employee-directory`, `job-analysis`, `job-automation`, `job-cache`, `job-discovery`, `job-import`, `linkedin-company-domains`, `linkedin-session-guard`, `live-view`, `model-tier-routing`, `rag-assistant-engine`, `referral-email`, `resume-pdf`, `robots-rules`, `two-stage-campaign`, `user-lock`.

Frontend pure tests: `landing-page/src/**/*.test.js` are discovered automatically by `scripts/run-tests.mjs` and run with Node's test runner.

## 3. Test isolation rules (important)

`lib/env.js` normally loads `.env` with `override: true` because production relies on `.env` being the source of truth. Automated tests must never touch the developer's real database, keys, mail or browser sessions. Therefore:

- API smoke tests set:
  - `HAMZOOH_TEST_MODE=true` — skips `.env` loading, startup legacy-owner backfill, campaign restart reconciliation and MongoDB connection.
  - `JOBS_FILE=<temp dir>/jobs.json` — job data is a temp copy; the test asserts the file is byte-for-byte unchanged after invalid requests.
  - `JOB_SCHEDULER_ENABLED=false`, `JOB_FEED_SCHEDULER_ENABLED=false`, `JOB_DIGEST_ENABLED=false`, `AUTO_SYNC_ENABLED=false` — no background collection, digest mail, browser status sync or timers.
  - A dynamically chosen free localhost port; the test kills the server process in `finally` and removes the temp directory.
- Other existing tests already use mocks/temp directories; `data-integrity` temporarily redirects `JOBS_FILE` to an OS temp file and restores it.
- CI additionally fails if any tracked file under `data/` changes during the test run.
- Never point tests at production `.env`, MongoDB Atlas, Gmail, Razorpay or LinkedIn accounts.

## 4. API test coverage vs. full endpoint count

`docs/API_INVENTORY.md` lists all **184 registered endpoints** (140 in `server.js`, 32 in `lib/job-automation-routes.js`, 12 in `lib/billing/routes.js`). Automated tests do not yet call every endpoint with valid authenticated state. Coverage is layered:
- Route-level tests mount and exercise route groups (`job-automation.test.js`, `job-discovery.test.js`, `company-import.test.js`, `background-jobs.test.js`, `apply-safety.test.js`, etc.).
- `api-smoke.test.js` verifies the real server wiring for key public/validation/admin-guard endpoints and the fallback behaviour.
- Unknown/unauthenticated endpoints are not brute-forced in smoke tests because that would require minting user sessions and could mutate real user files; those need dedicated authenticated fixtures (see `RISKS_AND_RECOMMENDATIONS.md`).

When you add a route:
1. Add it in the appropriate routes module/`server.js`.
2. Run `npm run docs:api` and commit the updated `docs/API_INVENTORY.md`.
3. Add a route test or extend `api-smoke.test.js` for its contract (success, validation error, auth guard).
4. Keep response shapes backwards compatible.

## 5. Regression policy

1. Every bug fix gets a regression test that failed before the fix and passes after it. Existing tests are never deleted or weakened to make new code pass.
2. Never skip, `.only`, comment out or bypass a failing test to get a green build. Investigate the root cause; fix the cause.
3. Before a change: run `npm run test:related -- <changed files>` (or record the relevant tier) to capture the baseline.
4. After the change: re-run the related tests, then the complete regression suite before merging. For extension changes also run `npm run test:e2e`.
5. CI must stay green. Mandatory checks: lint, API inventory, unit, integration, API smoke, E2E, full regression, frontend build, data-change guard.
6. Flaky timing waits must be made deterministic or given an explicit bounded timeout with a comment; assertions themselves are not relaxed. Example: the layout-B browser test waits up to 60 s for the review overlay because the filler's post-fill verification pass can exceed 20 s on slower machines; it still asserts every field value.
7. Test failures caused by real bugs are fixed in the application code. Recent example: standalone consent/terms checkboxes in `extension/filler.js` now use their own label as the question, so required consent no longer blocks form completion.

## 6. Bug-fix policy (how to handle a regression)

1. Reproduce with the smallest failing test or command.
2. Identify the root cause (use `git log`, import graph, `test:related`), not just the symptom.
3. Add or identify a test that fails because of the root cause. For browser-only issues, use `test/filler-browser.test.js` fixtures.
4. Fix the underlying module with the smallest change; do not add workaround branches in unrelated modules.
5. Run the focused test, then related tests, then the complete regression suite; for UI/extension changes run E2E and build.
6. Document the cause and fix in the PR/commit message and update this guide or the dependency map if the dependency relationships changed.

## 7. Adding new tests

- Backend: create `test/<area>.test.js` using `node:test` + `node:assert/strict`. It is picked up automatically by `scripts/run-tests.mjs`; no `package.json` edit is needed.
- Integration vs unit classification: add to the `INTEGRATION` set in `scripts/run-tests.mjs` when the test spans multiple modules/routes or uses the module-level route registration.
- Frontend pure logic: create `landing-page/src/**/*.test.js` (ESM, `node:test`); avoid JSX imports in pure tests.
- Data integrity: extend `test/data-integrity.test.js` when adding a new JSON store or required job field.
- Browser workflows: extend `test/filler-browser.test.js` with a mock fixture in `public/mock-*.html` and a real `filler.js` run; keep the user-approval assertion before submission.
- Keep tests isolated: temp directories, mocked network, no writes to tracked `data/` files.

## 8. CI/CD workflow

`.github/workflows/ci.yml` runs on pushes and pull requests to `main`/`master`:
1. Checkout + Node 22 (`actions/setup-node` with npm cache for root and `landing-page`).
2. `npm ci` and `npm ci --prefix landing-page`.
3. `npm run lint`
4. `npm run docs:api:check`
5. `npm run test:unit`
6. `npm run test:integration`
7. `npm run test:api`
8. `npm run test:e2e` (with `CHROME_PATH=/usr/bin/google-chrome`; skips cleanly if runner has no Chrome)
9. `npm test` (full regression)
10. `npm run build:frontend`
11. Fail if any tracked `data/` file changed during tests.

**Blocking pull requests** requires repository configuration outside the code: in GitHub open *Settings → Branches → Branch protection rules* for `main`/`master`, enable *Require status checks to pass before merging*, and select the `Lint, test and build / verify` check (plus review requirements). Without that setting, CI shows red but does not technically prevent a merge.

To verify the same commands locally before pushing: `npm run verify`.

## 9. Current tooling limits

- No TypeScript project, so "type check" is represented by `node --check` (JS), import/cycle checks and the Vite production build (JSX imports). There is no component-level DOM test framework for React pages.
- No style linter/config; adding ESLint is a possible follow-up and should not be done with unrelated broad rewrites.
- E2E requires a local Chrome/Chromium; it takes about 5 minutes for all 11 tests. It exercises the extension filler against local fixture pages, not the live ATS sites or the React dashboard.
- Mongo tests run against the JSON fallback/temp stores, not a real MongoDB instance; migration testing against Mongo remains a gap (see `RISKS_AND_RECOMMENDATIONS.md`).
