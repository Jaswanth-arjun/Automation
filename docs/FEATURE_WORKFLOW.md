# Safe Feature Development Workflow

> Follow this sequence for every new feature or modification. The goal is to add functionality without silently breaking existing features or user data. Last reviewed: 2026-12-23.

## 0. Quick checklist (copy into your PR)

- [ ] Requirements understood; existing related feature/modules inspected.
- [ ] Dependencies and side effects identified (`FEATURE_DEPENDENCY_MAP.md` + `npm run test:related`).
- [ ] Implementation plan written (small, isolated files; API/data compatibility checked).
- [ ] Tests written/updated first or alongside the code; bug fixes include a failing-then-passing regression test.
- [ ] Affected tests pass (`npm run test:related -- <files>`).
- [ ] Full regression passes (`npm test`, plus `npm run test:e2e` for extension/UI flow changes).
- [ ] Critical user workflows verified (see section 9).
- [ ] Diff reviewed; unrelated files untouched; no secrets logged.
- [ ] Docs updated (`ARCHITECTURE.md`, `FEATURE_DEPENDENCY_MAP.md`, `QA_TESTING.md`, and `npm run docs:api` if routes changed).
- [ ] CI green; failing tests investigated, never skipped or deleted to make CI pass.

## 1. Understand the feature requirements

- Write down the user-visible outcome, the exact acceptance criteria, and what must **not** change.
- Identify whether it touches public API contracts, stored data, auth/billing, shared UI components, queue/background work, 3rd-party services (AI, email, Razorpay, job boards, LinkedIn) or the Chrome extension.
- If the request is ambiguous, resolve the ambiguity before editing code. Do not expand scope with unrequested refactors.

## 2. Inspect existing related functionality

- Search the codebase with `code_search` for existing handlers/helpers before adding new ones.
- Read `docs/ARCHITECTURE.md`, `docs/FEATURE_DEPENDENCY_MAP.md` and `docs/API_INVENTORY.md`.
- Check the primary tests listed for the feature you will touch; run them to establish the baseline.

## 3. Identify dependencies and side effects

- `npm run test:related -- <planned files>` shows which tests depend on the files you plan to change.
- For shared modules (`server.js`, `lib/job-feed/normalize.js`, `lib/jobs-store.js`, `lib/company-domain.js`, `lib/model-router.js`, `resolveUser`/billing entitlements, `extension/filler.js`, shared frontend libs) complete the **Change Impact Analysis** in section 8 before editing.
- Look for: route collisions, response-shape changes, new required fields in JSON/Mongo records, global timers/state, startup writes, permission/admin boundaries, external calls in tests, and new environment variables.
- Check whether the change would break old stored records (missing fields) or old clients (renamed/removed JSON keys).

## 4. Create an implementation plan

- Keep changes small and reviewable; prefer a new pure module in `lib/<area>/` over growing `server.js`.
- Reuse existing helpers (`job-import.js`, `company-domain.js`, `jobIdentity.js`, `atsScore.js`, `jobs-store.js`) instead of duplicating business logic.
- Define API contract first: request/response shape, status codes and error JSON (`{ error, code? }`), default values.
- Define data migration/backfill if needed: additive fields with defaults, backward-compatible reads, atomic writes, no destructive rewrite.
- Decide the feature flag/env switch if behaviour is risky or external.
- List the tests you will add/update (unit, integration, API route/smoke, data integrity, browser if extension).

## 5. Write or update tests

- Add a failing test that expresses the requirement or reproduces the bug. For bug fixes this step is mandatory.
- Unit tests: pure functions, parsers, scoring, validation.
- Integration tests: module interactions and route handlers (mount route registration as existing tests do).
- API smoke tests: add contract checks to `test/api-smoke.test.js` only for safe read/validation paths with isolated data; never against real user data.
- Data tests: extend `test/data-integrity.test.js` when adding required fields or stores.
- Browser/extension tests: add a fixture in `public/mock-*.html` and a test in `test/filler-browser.test.js`; keep the approval-before-submit assertion.
- Keep tests deterministic: use temp paths (`JOBS_FILE`), mock external APIs, no real email/LinkedIn/AI calls.

## 6. Implement with minimal changes

- Touch only the modules required; do not reformat or refactor unrelated code.
- Preserve API contracts and response structures; add fields, do not rename/remove existing ones.
- Preserve backward compatibility for existing JSON/Mongo records and existing tests.
- Add a new route in the right routes module; avoid duplicating route paths (`npm run lint` catches duplicates).
- Do not import `server.js` from `lib/`; avoid circular dependencies (`npm run lint` catches them).
- Do not add a new dependency or change the stack unless clearly required and justified.
- Never log secrets/tokens (`data/gmail_tokens.json`, `.env`, session profiles).

## 7. Run affected tests

```bash
npm run lint
npm run test:related -- <changed files>
```

If `test:related` reports an unmapped code change it automatically runs the full suite; do not bypass that.
For route changes also run `npm run docs:api` then `npm run docs:api:check`.

## 8. Run the complete regression suite

```bash
npm test              # all non-browser tests (unit + integration + API + frontend pure)
npm run test:e2e      # when extension/filler or browser-visible flows changed (Chrome required, ~5 min)
npm run build:frontend
```

Or run `npm run verify` for the complete local gate. All checks must pass; if anything fails, fix the cause before continuing. Never delete/weaken tests or use skip/continue-on-error to hide a failure.

## 9. Verify existing critical user workflows

Manual/visual verification (because the React dashboard is not covered by browser E2E yet) at minimum for the areas you touched:
1. `/` landing loads, `/auth` login flow still renders.
2. `/dashboard/jobs`: job list loads, company logos render (fallback blank, never broken-ATS logo), job detail and analyzer open.
3. Job import: paste a public job link or cancel; invalid link shows a clear error.
4. `/dashboard/resume` and `/dashboard/applications`: existing resume/profile and application tasks still render.
5. Auto-apply extension flow: fill → review overlay → explicit approval → submit; required consent boxes are checked; nothing submits before approval.
6. Admin panel/job feed: admin auth still required; unauthenticated request returns 401 JSON.
7. Billing/subscription page still shows current plan and checkout does not fail silently.
8. Server logs: no unhandled rejections, no real `.env`/DB used by tests.

Record what you actually verified in the PR. If you could not verify a UI flow, say so explicitly.

## 10. Review the final changes

- Review `git diff` for unrelated edits, accidental data changes, secrets, debug logs and generated temp files.
- Confirm new tests are discovered (no package.json list edit needed) and existing tests untouched unless intentionally updated with justification.
- Check `data/` files are unchanged unless the feature intentionally migrates data; if data format changed, confirm old records still load.
- Confirm docs updated (dependency map/architecture/API inventory/testing report).

## 11. Update documentation

- `docs/API_INVENTORY.md`: regenerate with `npm run docs:api` when routes change.
- `docs/FEATURE_DEPENDENCY_MAP.md`: new feature/module, shared helper, high-risk dependency or test mapping.
- `docs/ARCHITECTURE.md`: structural changes, new store/model/env switch, new deployment requirement.
- `docs/QA_TESTING.md`: new test tier/file or changed commands.
- `docs/RISKS_AND_RECOMMENDATIONS.md`: new known risk or a risk you removed.
- Update README/env examples only when user-facing setup changes.

## Change Impact Analysis (for shared files/services/APIs/models/auth/global state)

Before editing, answer these in the PR or a short note:

1. **Who uses it?** Run `code_search` for the symbol and `npm run test:related -- <file>`; list direct + transitive consumers (frontend and backend).
2. **What contract changes?** Function signature, JSON request/response fields, status codes, error shape, file format, env var, DOM selectors, DB schema, auth requirement.
3. **What can break?** Old stored records, old clients, tests, admin/user isolation, billing tier gating, background jobs, startup side effects, external integrations.
4. **What is the safest approach?** Prefer additive changes, defaults, versioned/feature-flagged behaviour, a wrapper/adapter at the edge instead of changing shared internals, or a small isolated module.
5. **How will you verify?** Name the exact tests and manual workflows that cover each consumer; run baseline before and full suite after.

Example (recent real change): `extension/filler.js` consent checkbox fix — consumers were all ATS form flows; contract change was internal DOM question detection only; safest fix was to use the checkbox's own label when it matches consent wording, leaving group prompt logic untouched; verification: the 3 affected browser tests plus full E2E suite.

## Concrete example: adding a new job provider (safe path)

1. Inspect `lib/job-feed/providers*.js`, `collector.js`, `normalize.js`, `http.js` and `FEATURE_DEPENDENCY_MAP.md`.
2. Add provider code in a new file if substantial; export metadata only; reuse `normalize.js` and `http.js`.
3. Add a pure parser test (`test/job-discovery.test.js` or new file) with a saved HTML/JSON fixture; no live network.
4. Add the provider to the registry without changing existing provider output shapes.
5. Run `npm run test:related -- lib/job-feed/<new-file>.js lib/job-feed/providers.js`, then `npm test`.
6. Verify `/dashboard/post-jobs` review queue and `/api/admin/job-feed/status` with an admin session; confirm no duplicate jobs or broken logos.
7. Update `FEATURE_DEPENDENCY_MAP.md` if the provider adds a new module; update API inventory only if new admin routes are added.
