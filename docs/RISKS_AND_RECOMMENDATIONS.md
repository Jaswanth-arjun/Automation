# Remaining Risks & Recommendations

> Last reviewed: 2026-12-23. These are the gaps that remain after adding the regression/QA system, in priority order.

## High priority

1. **Monolithic `server.js` (≈8,640 lines, 140 routes, process-level singletons)**
   - Risk: Any edit can shift/break unrelated endpoints, middleware order, globals or startup side effects; code review and test selection are harder.
   - Mitigation already added: full lint/regression gate, API inventory, smoke tests, change-impact workflow.
   - Recommendation: incrementally extract cohesive route groups into `lib/**/routes.js` (like billing and job-automation) with tests, one group per PR. Do not do a big-bang rewrite.

2. **Authenticated API coverage is partial**
   - Risk: 184 endpoints exist, but automated tests do not call every endpoint with valid user/admin sessions. Auth, billing entitlements, Gmail mailbox scoping and multi-user isolation are the most dangerous untested paths.
   - Recommendation: add a test auth fixture/seed helper for Express route tests and cover high-risk authenticated endpoints: `/api/candidates*`, `/api/applications*`, `/api/emails*`, `/api/gmail*`, `/api/vault*`, `/api/subscription*`, admin billing/feed endpoints. Test cross-user access (user A cannot read user B's data) and admin 401/403.

3. **MongoDB production path and migrations are not tested against a real MongoDB**
   - Risk: `data-integrity.test.js` and most tests exercise JSON stores; Mongoose schemas (`strict:false`), `scripts/migrate-to-mongo.mjs`, indexes and concurrent writes can drift or fail in production.
   - Recommendation: add a CI service container for MongoDB (or mongodb-memory-server if dependency policy allows) with migration + schema compatibility tests. Keep migrations additive and idempotent; back up `data/` before running migrations.

4. **React dashboard lacks component/E2E browser coverage**
   - Risk: Only frontend pure logic is tested; page-level breakage (e.g., a blank page after refresh, broken routing or API contract mismatch) is only caught by Vite build/manual checks. The existing E2E tests cover the extension filler, not the React app.
   - Recommendation: add a small Playwright/Puppeteer smoke suite for `/`, `/auth`, and authenticated `/dashboard/jobs`, `/dashboard/applications`, `/dashboard/resume` against a test server with isolated data. Until then, keep the manual critical-flow verification in `FEATURE_WORKFLOW.md` mandatory for UI PRs.

5. **CI branch protection is not configured by code**
   - Risk: `.github/workflows/ci.yml` runs checks, but without GitHub branch protection a red PR can still be merged.
   - Recommendation: repository admin must enable *Require status checks to pass before merging* with `Lint, test and build / verify` on `main`/`master`, and enable *Require branches to be up to date*. The workflow has not yet run on GitHub from this environment; confirm it on the first push/PR.

6. **Browser E2E suite is slow (~5 minutes) and selector-fragile**
   - Risk: Slow feedback; browser tests depend on Chrome/Chromium availability and a 7k-line `filler.js` with DOM heuristics. CI may run it only after unit/integration/API tiers; a runner without Chrome skips it with a reported skip.
   - Recommendation: keep at least one browser available in CI and require the E2E check; split the long browser test file into parallel files/tiers if it exceeds acceptable CI time; add fixtures for every newly fixed ATS bug.

## Medium priority

7. **No TypeScript and no style linter/typecheck**
   - Risk: `npm run lint` checks syntax/imports/cycles/duplicate routes but not type errors, unused variables or style issues; JSX is only compile-checked by Vite build.
   - Recommendation: introduce ESLint (and optionally JSDoc/`checkJs` or gradual TypeScript) with a minimal baseline, separate PR, avoiding mass reformatting.

8. **JSON persistence concurrency and backup safety**
   - Risk: Several stores use `data/*.json`; only `jobs-store.js` has an atomic write helper. Concurrent requests or multiple processes can overwrite data; production relies on the Mongo path or container volume backups.
   - Recommendation: audit every JSON store for atomic write/read fallback; avoid multi-instance deployments without MongoDB; document and test backup/restore of the `data/` volume.

9. **Sensitive local files and admin bypass settings**
   - Risk: `.env`, `data/gmail_tokens.json`, `data/user_vault.json`, `sessions/` and browser profiles contain credentials; `ADMIN_DEV_BYPASS=true` on loopback and `ADMIN_API_KEY` must never be enabled in production. Tests now skip `.env` and real data, but manual scripts may not.
   - Recommendation: verify `.gitignore` covers secrets and sessions; add a pre-commit secret scan; ensure production env has `ADMIN_DEV_BYPASS` unset and a strong `ADMIN_API_KEY`; restrict vault/log endpoints.

10. **External integrations are tested with mocks only**
    - Risk: Job-board scraping (Avature/Greenhouse/Lever/Workday/Zoho/LinkedIn), AI providers, Gmail, Razorpay and LinkedIn browser automation can change externally; mock tests cannot catch site/provider changes.
    - Recommendation: keep parsers fixture-driven, add periodic non-blocking live smoke checks (manual/scheduled), and monitor AI provider failure handling (`ai-failure` tests) and feed scheduler logs.

11. **No database migration framework**
    - Risk: Ad-hoc schema changes or `scripts/migrate-to-mongo.mjs` edits can leave old records incompatible; startup legacy backfill writes files on boot.
    - Recommendation: document schema changes in PRs, add versioned idempotent migration scripts with dry-run, and add tests that load old-format JSON records and assert the app reads them safely. Keep startup backfill guarded in test mode.

12. **Legacy UI under `public/` and route registration in two places**
    - Risk: `public/index.html`/`public/admin.html` and React pages both call the API; API inventory is generated from three files (`server.js`, job-automation routes, billing routes). A future routes file not listed in `scripts/api-inventory.mjs` would be missed.
    - Recommendation: when adding a new routes module, add it to `SOURCES` in `scripts/api-inventory.mjs` and to the route-source list in `scripts/lint.mjs`. Retire legacy UI gradually only after parity tests exist.

## Low priority / maintenance

13. **Test suite discovery and classification**
    - `scripts/run-tests.mjs` auto-discovers files, but unit vs integration is a manual set (`INTEGRATION`). A new multi-module test not added there runs in regression/unit; still passes, but tier reports are less precise. Update the set when adding integration tests.
    - `scripts/test-related.mjs` maps JSX/data/extension files explicitly; unmapped code falls back to the full suite (safe but slower). Update mappings when adding new shared files.

14. **UI verification limitation**
    - This QA work was verified with lint, unit/integration/API tests, 11 browser tests for the extension, data-integrity checks and the Vite production build. The React dashboard was **not** visually reviewed in a browser in this environment; a manual smoke of critical pages is still required before a production release.

## Recommended next steps (order)

1. Enable GitHub branch protection for the new CI check and confirm the workflow passes on the first PR.
2. Add authenticated API route tests (user isolation + admin guards) with a seed/test-auth helper.
3. Add a MongoDB service-container migration/data-integrity test job.
4. Add React-smoke browser tests for the critical dashboard routes.
5. Introduce ESLint with a small baseline; then consider gradual typing for shared libs.
6. Audit and harden JSON store atomic writes and secret handling.
