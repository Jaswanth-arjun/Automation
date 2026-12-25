# Test Execution Report

## Environment

- Date: 2026-12-23
- OS: Windows (Git Bash); Node.js v22.19.0; npm; local Google Chrome installed (used for browser E2E)
- Repository root: `D:\Automation`
- API smoke tests ran with `HAMZOOH_TEST_MODE=true`, isolated temp `JOBS_FILE`, free local port, schedulers and auto-sync disabled, `MONGODB_URI=''` (no real DB, mail, AI, or account use)
- No source changes were committed or pushed

## 1. Baseline (before QA changes)

| Check | Result |
| --- | --- |
| Existing `npm test` (27 files listed in old package.json) | 260 pass, 0 fail (~19.4 s) |
| Omitted tests run separately: `test/company-domain.test.js` + 2 landing-page tests | 17 pass, 0 fail |
| Existing `test/filler-browser.test.js` (not in old `npm test`) | 8 pass, 3 fail — layout A/B tests showed consent/terms checkboxes left unchecked; layout B submit overlay test failed because step 1 could not complete |
| Lint / CI / API smoke / data integrity | Did not exist |

The 3 browser failures were latent bugs in the unrun suite, not caused by the QA additions. They were investigated and fixed (see section 3).

## 2. Final results (after all changes)

| Check | Command | Exit | Result |
| --- | --- | --- | --- |
| Static lint + architecture checks | `npm run lint` | 0 | Passed: 159 JS files syntax-checked, 8 JSON files parsed, 352 relative imports resolved, 184 Express routes checked with 0 duplicates, 0 circular imports in `lib/`; 53 JSX files not syntax-checked (covered by Vite build) |
| API inventory freshness | `npm run docs:api:check` | 0 | Passed: 184 endpoints up to date (`docs/API_INVENTORY.md`) |
| Unit tier | `npm run test:unit` | 0 | 170 pass, 0 fail, 0 skipped (~5.11 s) |
| Integration tier | `npm run test:integration` | 0 | 168 pass, 0 fail, 0 skipped (~16.04 s) |
| API smoke tier | `npm run test:api` | 0 | 1 pass, 0 fail, 0 skipped (~1.64 s); real server, isolated temp job data, no data mutation |
| Frontend pure tests | `npm run test:frontend` | 0 | 9 pass, 0 fail, 0 skipped (~0.10 s) |
| Full regression suite (final run) | `npm test` | 0 | **366 pass, 0 fail, 0 skipped**, 0 cancelled, ~37.3 s |
| Browser end-to-end tests | `npm run test:e2e` | 0 | **11 pass, 0 fail, 0 skipped**, ~266.8 s (4 m 27 s) — full suite run after the filler fix and timeout correction |
| Frontend production build | `npm run build:frontend` | 0 | Passed in ~1.67 s; only Vite chunk-size warning (>600 kB) for existing large chunks |
| Tracked data unchanged by tests | `git status --porcelain -- data/` | — | Empty (no data files modified) |
| Leftover test server/browser processes | process check | — | None |

Regression count breakdown: 366 in `npm test` (including 9 frontend pure tests in the unit tier). The 11 browser E2E tests are separate (`npm run test:e2e`).

### New test files added (15 tests)

| File | Tests | Focus |
| --- | --- | --- |
| `test/avature.test.js` | 4 | Avature/Harman structured import, headings, location, split-span repair, listing-page rejection |
| `test/company-logo.test.js` | 6 | ATS/logo rejection, domain candidates, logo sources, HTML extraction, resolver empty contract |
| `test/data-integrity.test.js` | 4 | `jobs.json` validity/uniqueness/URLs, JSON store shapes, atomic store + corrupt tolerance, link key stability |
| `test/api-smoke.test.js` | 1 (multiple contract assertions) | Real server boot, `/api/status`, `/api/jobs`, validation + SSRF/link guards, `/api/company-logo`, `/api/ai/models`, admin 401, JSON 404, static HTML, no job-store mutation |

Also newly included in `npm test` / CI: `test/company-domain.test.js`, `landing-page/src/components/JobAnalyzerModal.helpers.test.js`, `landing-page/src/components/jobTitle.test.js`, and `test/filler-browser.test.js` (E2E tier).

### Related-test selector checks

| Command | Selected tests | Result |
| --- | --- | --- |
| `node scripts/test-related.mjs data/jobs.json` | `test/data-integrity.test.js` | 4 pass |
| `node scripts/test-related.mjs landing-page/src/components/CompanyLogo.jsx` | `test/company-logo.test.js`, `test/company-domain.test.js` | 14 pass |
| `node scripts/test-related.mjs lib/avature.js` | `test/avature.test.js` | 4 pass |

## 3. Failures found during implementation and how they were resolved

1. **API smoke isolation**
   - Issue: initial smoke test used `PORT=0` (server printed `localhost:0`) and `lib/env.js` loads `.env` with `override: true`, so the spawned server connected to the real MongoDB and started the 15 s background sync timer.
   - Fix: test now picks a free port via `net`; added `HAMZOOH_TEST_MODE` (skips `.env`, startup data backfill/reconcile, MongoDB) and `AUTO_SYNC_ENABLED=false` guards with production default behaviour preserved; test uses a temp `JOBS_FILE` and asserts it stays byte-for-byte unchanged. No live DB/timer use occurred on later runs.
2. **New test expectations**
   - `data/application_blueprints.json` is an object (not array), `normalizeJobLinkKey` keeps the protocol and returns `null` for empty input. Test expectations were corrected to the real existing contracts; app code was not changed for this.
3. **Stale API inventory**
   - Adding the test-mode guard shifted line numbers after route registrations; regenerated `docs/API_INVENTORY.md`. `npm run docs:api:check` passes.
4. **3 latent browser E2E failures (real bug)**
   - Root cause: in `extension/filler.js`, a standalone consent/terms checkbox sits beside unrelated radio/checkbox controls; the group-prompt walk picked a neighboring field's prompt as its question. The terms/consent box stayed unchecked, so the required consent blocked layout B step 1 and the review/submit overlay.
   - Fix (minimal, in `extension/filler.js` `fillChoices`): for a checkbox, if its own label matches consent/terms wording (`privacy|acknowledge|agree|terms|consent|i understand|i certify|personal data`), use that label as the question. Existing browser tests act as regression tests; no assertion was weakened or removed.
   - After fix, layout A and layout B submit tests passed; layout B work-auth test then failed because `waitForSelector('#hamzooh-do-submit')` had a 20 s timeout while the filler's post-fill verification pass needed ~21–25 s on this machine. Timeout was raised to 60 s with a comment (the work-auth `Yes` assertion and all field assertions are unchanged). Layout B then passed.
   - Full browser suite rerun: 11 pass, 0 fail (~266.8 s).

## 4. What was NOT verified / limitations

- **GitHub Actions workflow was not executed on GitHub** from this environment. The YAML was added and reviewed, but first-run validation and branch protection must be done after pushing (see risks doc).
- **React dashboard UI was not visually reviewed** in a browser; verified only through frontend pure tests and Vite production build. Critical dashboard workflows still need a manual smoke per `docs/FEATURE_WORKFLOW.md`.
- **No real MongoDB/migration test** was run; persistence tests use isolated JSON/temp stores. The test-mode guard intentionally prevents connecting to real MongoDB.
- **No live external-service tests** (job boards, LinkedIn, Gmail, AI providers, Razorpay); these are covered by mocks/fixtures only.
- **No TypeScript/typecheck or ESLint config** exists; the lint gate is syntax/imports/cycles/duplicate-route checking plus Vite build for JSX.
- **Linux E2E browser path** (`/usr/bin/google-chrome` candidate + CI `CHROME_PATH`) was added but only exercised on local Windows Chrome; if a CI runner has no Chrome/Chromium, `test:e2e` skips by design and the report should be read accordingly.
- Vite build reports a pre-existing chunk-size warning (>600 kB); build succeeds.

## Follow-up changes (23 Dec 2026): live mirror and unnecessary waits

- **Live mirror (`lib/live-view.js`, `server.js`, `landing-page/src/components/LiveAutomationView.jsx`)**: uses CDP `Page.startScreencast` and serves the latest JPEG from memory; one bounded seed screenshot only when a static page sends no frame; frames are acknowledged; old streams are stopped on tab switch; a stale frame is never paired with a new URL; no usable page clears the old frame and URL. Dashboard polls frames every 500 ms and metadata every 900 ms (slower when the tab is hidden) and shows "Updating" while a new page is loading. The server forgets a campaign's stream on start, resume and stop, and `/live` now includes `syncing` and `streaming` (existing fields unchanged).
- **Search and company resolution (`lib/tracker-engine.js`, `lib/bot-engine.js`)**: zero-result LinkedIn searches return as soon as the empty state renders and skip scrolling; real result pages keep the same human-like scroll and pause sequence. Stage 2 company-page probes use render-condition waits with a 1.2–1.5 s minimum dwell instead of fixed 4–4.5 s sleeps. LinkedIn action delays (`MESSAGE_DELAY`, `STAGE_DELAY`, invite gaps, typing pauses, `delayBetweenConnections`, `delayBetweenRoles`) are unchanged.
- **Employer website fallback (`lib/company-domain.js`, `server.js`)**: when a saved job record is missing, the employer's own careers host from the posting link identifies the website, so wrong same-named LinkedIn pages (for example Harman Food Catering instead of the real employer) are rejected. Job-board/ATS hosts remain ignored.
- **Checks after follow-up**: `npm run lint` passed; `node --test test/live-view.test.js test/company-domain.test.js` 16 pass / 0 fail; `npm test` 297 pass / 0 fail (~17.30 s); `npm run build:frontend` passed; `npm run docs:api:check` passed. A real headless-Chrome probe of `LiveView` returned JPEG frames with 0 `page.screenshot` calls and showed a changed frame after a DOM update. The browser E2E suite was not re-run for this follow-up.

## Follow-up changes (23 Dec 2026): Stage 1.5 same-college alumni step

- **When it runs**: after Stage 1 finishes and before Stage 2 starts, for every campaign — even when Stage 1 found first-degree connections (`lib/referral-campaign-engine.js` `runAlumniStage`). If verified alumni are found, they get personalised connection-request notes before Stage 2. If no alumni are found (or all are already contacted/rejected), the step finishes and Stage 2 starts directly. If connection requests are disabled (`sendInvites: false`) or the profile has no college/university name, the step is skipped with a clear log and Stage 2 still runs.
- **How it finds alumni** (`lib/tracker-engine.js` `searchLiveAlumni`, `lib/alumni.js`): resolves the candidate's college page to its numeric LinkedIn school id, then searches People with the confirmed `currentCompany` facet and `schoolFilter` facet. If the school page cannot be resolved it falls back to `currentCompany` + college-name keywords, and finally to company + college keywords. Every candidate is verified on their own profile before any request: Education must list the candidate's college (name, distinctive words or acronym), and when the company facet was not used, Experience must show a current role at the company. Unverified profiles are skipped without sending.
- **Personalised note**: `buildAlumniNote` writes a note of at most 300 characters in the recipient's first name, the candidate's real name/year/branch/college, the job role and company, and explicitly mentions being from the same college and connecting as a fellow alumnus. `LinkedInBotEngine.connectViaProfilePage` accepts `noteOverride` + `requireNote`, so the alumni note is typed in the modal and the flow never falls back to "Send without a note". Gender inference is skipped for these notes and typing delays are unchanged.
- **Stage isolation**: alumni people have `phase: 'alumni'`, `action: 'alumni_invite'`, and their own `stats.stageAlumni` block (`target`, `matched`, `sent`, `failed`, `skipped`, `status`) plus `alumniSent` / `stageAlumniComplete`. They never count in `stage1` or `stage2` stats, never consume Stage 2 per-role quotas, are excluded from Stage 2 search/dedupe, and are skipped on resume. Same human-like `MESSAGE_DELAY` (10–18 s) applies between alumni requests; Stage 1/2 delays are untouched.
- **Checks**: `npm test` 317 pass / 0 fail (~17.91 s) at the time of this change; later follow-ups brought the suite to 319 pass. `npm run lint` passed; `npm run build:frontend` passed. A real headless-Chrome mock run of `searchLiveAlumni` confirmed school-id resolution, `currentCompany` + `schoolFilter` URL construction and candidate scraping. Real LinkedIn campaign sending was not run in this environment; the browser E2E suite was not re-run.

## Follow-up changes (23 Dec 2026): live mirror flicker and same-brand company pages

- **Live mirror flicker (`landing-page/src/components/LiveAutomationView.jsx`, `LiveAutomationView.css`, `server.js`)**: each new frame is decoded off-screen first and then swapped above the last painted frame, so a slow or failed poll never blanks the screen. Frame responses allow browser reuse of the same cache-busted URL. Polling stops when the campaign is not active, and `/live` reports "No automation is running for this campaign." instead of a stale "starting up" state after a campaign stops or needs attention.
- **Company page resolution (`lib/company-domain.js`, `lib/tracker-engine.js`, `lib/bot-engine.js`)**: domains under the same brand root now match (`jobsearch.harman.com` ↔ `harman.com` / `careers.harman.com`), while different brands still do not. Company slugs use the brand root instead of careers subdomain labels and try common forms such as `harman-international`. A headless-Chrome mock run confirmed `Harman` skips the unrelated `/company/harman/` page and confirms the real `/company/harman-international/` page (ID 162287) through its `harman.com` website.
- **Checks after follow-up**: `npm test` 319 pass / 0 fail (~18.17 s); `npm run test:unit` 150 pass; `npm run test:integration` 168 pass; `npm run lint` passed; `npm run build:frontend` passed; `npm run docs:api:check` passed.

## Follow-up changes (24 Dec 2026): job link reader on every server (Workday and browser path)

- **Browser path on every platform (`lib/chrome-path.js`)**: the server and every engine now share one Chrome/Chromium lookup that checks `CHROME_PATH`, `PUPPETEER_EXECUTABLE_PATH` and `CHROME_BIN`, plus Linux (`/usr/bin/chromium`, `/usr/bin/google-chrome`), macOS and Windows install paths. Earlier `server.js` checked only Windows paths, so the Linux/Docker server could not render a JavaScript job page and reported `A browser is required to read this job page`.
- **Workday links without a browser (`lib/workday-job.js`, `server.js`)**: Workday API calls use a plain `https.get` reader because Node's `fetch` client receives HTTP 429 HTML from Workday while the same request returns JSON over https. Locale prefixes and the `/apply` step suffix are removed before building the API path, `myworkdaysite.com` is accepted, case variations of the site segment are retried, the internal org number is removed from the company name (`1000 KLA Corporation` -> `KLA Corporation`), and the real location is kept. When the API is rate-limited, the static page JSON-LD is used.
- **One-line posting text (`lib/job-import.js`, `lib/job-analysis.js`)**: some JSON-LD descriptions arrive as one long line. A single site-chrome phrase inside it (for example `equal employment opportunity`) used to discard the whole posting; a wall of text is now split into sentences and read again only when the normal pass returns nothing. Non-200 career pages that block Node fetch with 403/429 retry through the plain https reader.
- **Clear error**: when no browser can start, the real reader error is reported first (for example a closed Workday link) instead of a generic browser message.
- **Checks after follow-up**: `npm test` 336 pass / 0 fail (~20.32 s); `npm run test:unit` 167 pass; `npm run test:integration` 168 pass; `npm run lint` passed; `npm run docs:api:check` passed. Local `/api/jobs/import` against the KLA Workday link (normal and `/apply` forms) returned title `Mechanical Design Engineer`, company `KLA Corporation` and the full description. Real Linux/Docker server, live dashboard UI and browser E2E were not run here.

## Follow-up changes (24 Dec 2026): accurate company name on job links

- **Workday subsidiary names (`lib/workday-job.js`)**: Workday's API names the hiring legal entity, which can be a regional subsidiary of the career-site brand. For example, `kla.wd1.myworkdayjobs.com/UR/...` returns `3110 K-T India`, which used to be shown as `K T India`. `workdayCompanyName` now strips the internal org number and compares the legal name with the tenant brand from the career-site host. When the brand is part of the legal name (`1000 KLA Corporation`), the full name is kept. When it is not (`3110 K-T India` on `kla`), the tenant brand is used (`KLA`). Generic tenant/site labels (`search`, `careers`, `ur`, `hr`, `campus`, and similar) never replace the legal name.
- **All links (`landing-page/src/lib/jobIdentity.js`)**: `cleanCompanyName` now drops a leading internal legal-entity number (`3110 K-T India` -> `K-T India`, `1000 KLA Corporation` -> `KLA Corporation`) for every job source, including static page metadata and JSON-LD.
- **Checks after follow-up**: `npm test` 337 pass / 0 fail (~18.52 s); `npm run test:unit` 168 pass; `npm run lint` passed. Workday blocks requests from this test IP with HTTP 429, so the live KLA import was checked against the real API payload (`hiringOrganization.name = "3110 K-T India"`) and the new unit tests, not by a fresh end-to-end import. Real Linux/Docker server and dashboard UI were not run here.

## Follow-up changes (24 Dec 2026): college name only for alumni and steady live mirror

- **College name only (`lib/alumni.js`, `lib/tracker-engine.js`, `lib/bot-engine.js`)**: the candidate's college name is cleaned before matching, LinkedIn school lookup, search keywords and notes. Saved scores (`CGPA: 7.5/10`, `85%`) and a city/address after the first comma (`N.B.K.R. Institute of Science and Technology, Tirupati`) are dropped, so the alumni search uses and shows only `N.B.K.R. Institute of Science and Technology`. `cleanCollegeName` is applied in `primaryCollege`, `buildAlumniSearchUrls`, `buildAlumniNote` and the live alumni search, and `senderCollege` is cleaned for general notes.
- **No mirror off/on during tab switches (`lib/live-view.js`)**: profile checks and alumni search open and close temporary tabs, and the mirror treated each tab change or closed tab as "no automation" and cleared the screen. The latest painted frame is now kept for a short grace period (8 s while polls continue) and shown with its own URL and the "Updating" label until the next tab paints; a tab that closes before the next one opens gets the same cached frame instead of "Waiting for the automation browser…". The frame is never paired with the new URL, stopped/finished campaigns still clear immediately, and the cache is cleared on start, resume and stop.
- **No alumni fallback waste (`lib/alumni.js`, `lib/tracker-engine.js`)**: when the company is confirmed (`companyId`), the search no longer adds a global `keyword` attempt: that attempt returned unrelated people and opened each profile only to reject it. When the confirmed company + school facet search shows "No results", Stage 1.5 stops at once and Stage 2 starts. The 15-profile verification run seen in the KLA log came from that global keyword attempt.
- **Checks after follow-up**: `npm test` 340 pass / 0 fail (~18.21 s); `npm run lint` passed. Real LinkedIn alumni search and the deployed dashboard were not run here.

## Follow-up changes (25 Dec 2026): per-user Stage 1.5 college filter

- **College filter input (`landing-page/src/pages/LinkedInAutomation.jsx`, `landing-page/src/lib/jobIdentity.js`)**: the campaign launcher has a `College / University name` field. It starts with the first college in that user's own Profile education and can be edited for any college. The value is cleaned (CGPA/address dropped) and saved in campaign prefs and `config.collegeName`.
- **Backend and engine (`server.js`, `lib/referral-campaign-engine.js`)**: `POST /api/campaigns` accepts and cleans `collegeName`; resume updates it. Stage 1.5 uses `config.collegeName` when present, else the Profile college. No college is hardcoded.
- **Currently or previously worked (`lib/alumni.js`, `lib/tracker-engine.js`, `lib/referral-campaign-engine.js`)**: people search uses the confirmed `currentCompany` + `schoolFilter` facets first. If no current employees match, it also tries LinkedIn's `pastCompany` facet with the same school filter. A past-company candidate is accepted only when the profile Experience names the target company; a current-role requirement is not applied to that facet. Profiles are still verified for the college before any note is sent.
- **Checks**: `npm test` 366 pass / 0 fail (~37.3 s); `npm run lint` passed; `npm run build:frontend` passed. Real LinkedIn search with the new filters was not run here.
