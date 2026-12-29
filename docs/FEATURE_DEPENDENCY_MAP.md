# HAMZOOH Feature Dependency Map

> Keep this map current whenever a module, shared helper, route group or data store changes. Last reviewed: 2026-12-29.

> **Path note:** Paths below use the pre-modularization `lib/` and `landing-page/src/{pages,components,lib}/` names for historical context. Canonical locations are now `backend/src/modules/<feature>/`, `backend/src/shared/`, and `landing-page/src/features/<feature>/`; legacy `lib/` files are thin re-export shims. See `MODULAR_STRUCTURE.md` for the complete module purpose table and old→new file mapping. The dependency relationships and test mappings on this page still apply.

## 1. How to read this map

- **Feature → modules**: files that implement the feature.
- **Depends on**: other features/services that must work for it to work.
- **Touched by shared**: shared modules whose change can alter this feature.
- **Primary tests**: the tests that must pass when the feature changes.
- Run `npm run test:related -- <file>` to auto-select tests from the import graph; the table below adds mappings for JSX/data/extension files that Node cannot trace.

## 2. Feature dependency table

| Feature | Key modules | Depends on | Shared modules that can break it | Primary tests |
| --- | --- | --- | --- | --- |
| Job feed collection & scheduling | `lib/job-feed/collector.js`, `discovery.js`, `providers*.js`, `pipeline.js`, `verifier.js`, `lib/job-scheduler.js`, `job-feed/background-jobs.js` | normalize, jobs-store, company-registry, job-digest | `job-feed/normalize.js`, `job-feed/http.js`, `jobs-store.js`, `company-domain.js`, `server.js` registration | `job-discovery.test.js`, `job-automation.test.js`, `background-jobs.test.js`, `robots-rules.test.js`, `job-cache.test.js`, `api-smoke.test.js` |
| Company registry & import | `lib/job-feed/company-registry.js`, `company-import.js`, `career-portal.js`, `extractor.js` | normalize, verify, job-feed HTTP | normalize/http, `job-import.js`, `company-domain.js` | `company-import.test.js`, `job-discovery.test.js`, `data-integrity.test.js` |
| Job review/admin | `lib/job-feed/collector.js` (review queue), `lib/job-automation-routes.js`, `landing-page/src/pages/AdminJobs.jsx`, `public/admin.html` | admin-access, job feed, jobs-store | `admin-access.js`, `server.js` middleware, `lib/billing/routes.js` (admin billing) | `job-automation.test.js`, `job-discovery.test.js`, `api-smoke.test.js` |
| Job import (link/ATS) | `lib/job-import.js`, `lib/avature.js`, `server.js` `/api/jobs/import`, Jobs UI import modal | company-domain, shebang/HTML extraction, jobs-store | `job-import.js`, `avature.js`, `server.js` validation, `companyLogo.js` | `job-import.test.js`, `avature.test.js`, `api-smoke.test.js`, `data-integrity.test.js` |
| Company logo resolution | `lib/company-logo-resolver.js`, `company-domain.js`, `landing-page/src/lib/companyLogo.js`, `components/CompanyLogo.jsx`, `server.js` `/api/company-logo` | company-domain, HTTP fetch, logo cache | `company-domain.js`, `companyLogo.js`, `CompanyLogo.jsx`, `job-import.js` (logo extraction) | `company-logo.test.js`, `company-domain.test.js`, `api-smoke.test.js`, `data-integrity.test.js` |
| Jobs browsing & saved jobs | `landing-page/src/pages/Jobs.jsx`, `JobDetail.jsx`, `SavedJobs.jsx`, `lib/jobIdentity.js`, `jobOwnership.js`, `savedJobsStore.js`, `jobMatch.js`, `server.js` `/api/jobs*` | jobs API, auth, job scoring | `jobIdentity.js`, `atsScore.js`, `jobs-store.js`, `server.js` `/api/jobs` handlers | `job-import.test.js`, `ats-score.test.js`, `data-integrity.test.js`, frontend `jobTitle.test.js` |
| Job analysis & ATS scoring | `landing-page/src/components/JobAnalyzerModal*`, `lib/job-analysis.js`, `landing-page/src/lib/atsScore.js`, `keyword-audit.js`, `server.js` `/api/ats`, `/api/jobs/analyze` | model-router, job-import | `atsScore.js`, `model-router.js`, `server.js` AI middleware | `job-analysis.test.js`, `ats-score.test.js`, `model-tier-routing.test.js`, `JobAnalyzerModal.helpers.test.js` |
| Job digest | `lib/job-digest/*`, `lib/job-automation-routes.js` `/api/me/*` | job feed/normalize, job matching, mailer, auth | normalize, `jobs-store.js`, `matcher.js`, `mailer.js`, `resolveUser` | `job-automation.test.js`, `api-smoke.test.js` |
| Resume tailoring & PDF | `lib/resume-pdf.js`, `resume-sections.js`, `cover-letter.js`, `cover-letter-pdf.js`, `landing-page/src/lib/resumeTemplates.js`, `resumeOrder.js`, `server.js` resume routes | model-router, profile/master resume, Chrome for edited PDF | `model-router.js`, `resume-sections.js`, `server.js` static/upload, `public/` | `resume-pdf.test.js`, `referral-email.test.js`, `ai-failure.test.js` |
| Applications / auto-apply | `lib/application-tasks.js`, `auto-apply-engine.js`, `apply-intelligence.js`, `blueprint-engine.js`, `answer-memory.js`, `vault-manager.js`, `server.js` `/api/applications/*`, `landing-page/src/pages/Apply.jsx`, `components/AutoApplyTaskPanel.jsx` | resume/PDF, vault, model-router, extension, user-lock | `application-tasks.js`, `apply-intelligence.js`, `vault-manager.js`, `user-lock.js`, `model-router.js` | `apply-intelligence.test.js`, `auto-apply-autonomous.test.js`, `apply-safety.test.js`, `auto-apply-form.test.js`, `auto-apply-narrative.test.js`, `user-lock.test.js`, `two-stage-campaign.test.js`, `api-smoke.test.js` |
| Extension form filler | `extension/filler.js`, `background.js`, `agent.js`, `auto-trigger.js`, `bridge.js`, `extension/manifest.json`, `public/mock-apply-*.html` | profile/vault answers, application task API, CDP, review overlay | `filler.js`, `extension/*`, `public/mock-*.html`, `test/filler-browser.test.js` helpers | `filler-browser.test.js` (Chrome), `apply-intelligence.test.js`, `auto-apply-form.test.js` |
| AI routing & assistant | `lib/model-router.js`, `ai-provider.js`, `advanced-ai-engine.js`, `rag-assistant*.js`, `gpt6-vision-engine.js`, `vision-agent.js`, `landing-page/src/components/HamzoohAssistant.jsx`, `server.js` `/api/ai/*`, `/api/chat`, `/api/rag` | env keys, billing tier context, usage store | `model-router.js`, `ai-provider.js`, `ai-failure.js`, `server.js` AI middleware + AsyncLocalStorage | `model-tier-routing.test.js`, `ai-failure.test.js`, `rag-assistant-engine.test.js`, `job-analysis.test.js` |
| LinkedIn outreach/campaigns | `lib/session-manager.js`, `chrome-profile.js`, `bot-engine.js`, `tracker-engine.js`, `referral-campaign-engine.js`, `campaign-store.js`, `email-discovery.js`, `employee-directory.js`, `linkedin-*.js`, `live-view.js`, `server.js` `/api/campaigns/*`, `/api/linkedin*`, `landing-page/src/pages/LinkedInAutomation.jsx`, `LiveAutomationView.jsx` | Chrome sessions, employee directory, mail, AI, auth | `chrome-profile.js`, `session-manager.js`, `campaign-store.js`, `server.js` socket/globals | `two-stage-campaign.test.js`, `campaign-attention.test.js`, `employee-directory.test.js`, `linkedin-company-domains.test.js`, `linkedin-session-guard.test.js`, `live-view.test.js`, `referral-email.test.js` |
| Mail automation | `server.js` `/api/emails/*`, `/api/gmail/*`, `/api/ai/mail/*`, `lib/job-digest/mailer.js`, `lib/job-feed/../job-digest/email.js`, `landing-page/src/pages/MailAutomation.jsx`, `lib/mailSignals.js`, `google` OAuth via env | Google OAuth, mailbox context, AI | `server.js` Gmail mailbox ALS, `resolveUser`, mailer/email modules | `referral-email.test.js`, `job-automation.test.js`, `api-smoke.test.js` |
| Candidates & profile | `server.js` `/api/candidates/*`, `landing-page/src/pages/Profile.jsx`, `Resume.jsx`, `lib/auth.jsx`, `CompleteProfileModal.jsx` | auth, storage, billing entitlements | `server.js` candidate model helpers, `resolveUser`, `gender-cache`/master resume | `api-smoke.test.js`, `data-integrity.test.js`, `employee-directory.test.js` |
| Auth & per-user isolation | `server.js` `/api/auth/*`, `lib/admin-access.js`, `lib/billing/entitlements.js`, `lib/user-lock.js`, `landing-page/src/lib/auth.jsx`, `accountStorage.js`, `postLoginRedirect.js` | user store, sessions, Gmail/LinkedIn tokens | `resolveUser`, `hasAdminSession`, `admin-access.js`, `entitlements.js`, `server.js` middleware order | `linkedin-session-guard.test.js`, `user-lock.test.js`, `api-smoke.test.js` |
| Billing/subscription | `lib/billing/*`, `lib/automation-routes?` (registered via `lib/billing/routes.js`), `landing-page/src/pages/Subscription.jsx`, `lib/billing.js` | entitlements, Razorpay webhook, auth | `billing/plans.js`, `entitlements.js`, `billing/store.js`, `server.js` rawBody JSON parser | `api-smoke.test.js`, `model-tier-routing.test.js`, `background-jobs.test.js` |
| Frontend dashboard shell | `landing-page/src/App.jsx`, `main.jsx`, `components/DashboardLayout.jsx`, `Sidebar.jsx`, `TopNav.jsx`, `MobileNav.jsx`, `lib/api.js`, `landing-page/vite.config.js` | all API routes, auth, React router | `lib/api.js`, `auth.jsx`, Vite config proxy | Frontend pure tests + `npm run build:frontend`; visual check manual |
| Data persistence & migrations | `lib/db.js`, `lib/mongodb.js`, `lib/jobs-store.js`, `lib/campaign-store.js`, all JSON stores in `data/`, `scripts/migrate-to-mongo.mjs` | filesystem/volume, MongoDB | All store modules, startup legacy backfill, Mongo schemas | `data-integrity.test.js`, `job-cache.test.js`, `api-smoke.test.js`, tests using temp stores |

## 3. Shared services, utilities and APIs

### Highest fan-in modules (from baseline import analysis + lint graph)

| Module | Imported by (approx.) | Risk when changed |
| --- | --- | --- |
| `lib/job-feed/normalize.js` | 10 | Every feed provider, digest matching, review queue, job import; URL/dedupe/salary/date regressions |
| `lib/chrome-profile.js` | 7 | All LinkedIn/browser automation, session isolation, extension flows |
| `lib/mongodb.js` | 6 | Every Mongo model/persistence path |
| `lib/company-domain.js` | 6 | Logo resolution, job import, company cleanup, LinkedIn slugs |
| `landing-page/src/lib/jobIdentity.js` | 6 (shared FE/BE) | Job titles, company cleaning, filters, role keyword filtering in UI and API |
| `lib/job-feed/http.js` | 6 | All outbound feed scraping, redirects, SSRF protection |
| `lib/db.js`, `lib/jobs-store.js` | 5 each | All JSON reads/writes |
| `server.js` | composition root | 184 endpoints + globals + startup jobs |

### Shared API groups that many UI features call

- `/api/auth/*`, `/api/candidates/*`, `/api/config` — every logged-in page.
- `/api/jobs*`, `/api/company-logo`, `/api/ats` — Jobs, JobDetail, SavedJobs, AdminJobs, JobAnalyzer.
- `/api/ai/*`, `/api/chat`, `/api/rag` — assistant, analysis, tailoring, mail, vision.
- `/api/applications/*`, `/api/extension/*`, `/api/vault/*` — Apply page + extension.
- `/api/me/*`, `/api/admin/job-feed/*` — digest settings and admin feed console.
- `/api/subscription/*`, `/api/plans`, `/api/razorpay/*`, `/api/admin/billing/*` — pricing/subscription/admin.

### Shared frontend components/utilities

`CompanyLogo.jsx`, `DashboardLayout.jsx`, `Sidebar.jsx`, `JobCard.jsx`, `MatchScore.jsx`, `lib/api.js`, `auth.jsx`, `accountStorage.js`, `jobMatch.js`, `matchScore.js`, `resumeTemplates.js`. Changes here affect many screens even when no backend file changes.

## 4. High-risk change matrix

| If you change... | Evaluate these consumers | Minimum tests to run |
| --- | --- | --- |
| `server.js` (routes, middleware order, globals) | All 184 endpoints, auth, CORS, static serving, startup timers | `npm test` (automatic full run via `test:related`), `npm run test:e2e` if UI flow affected |
| `lib/jobs-store.js` or `data/jobs.json` shape | Jobs API, feed collector, digest, admin review, import, UI | `data-integrity`, `job-automation`, `job-discovery`, `job-import`, `api-smoke` |
| `lib/company-domain.js` / `logo` modules | Import, logo endpoint, job cards, LinkedIn slugs, ATS logos | `company-domain`, `company-logo`, `job-import`, `avature`, `linkedin-company-domains`, `data-integrity` |
| `lib/job-feed/normalize.js` or `http.js` | Every provider, discovery, digest, review | `job-discovery`, `job-automation`, `company-import`, `robots-rules`, `background-jobs` |
| `extension/filler.js` | All auto-apply form flows | `npm run test:e2e`, `apply-intelligence`, `auto-apply-form` |
| `lib/model-router.js` / AI middleware | Every AI feature, cost/usage, maintenance notice | `model-tier-routing`, `ai-failure`, `job-analysis`, `rag-assistant-engine` |
| `resolveUser`/entitlements/admin access | Billing tiers, mailbox, admin APIs, all `/api` requests | `api-smoke`, `user-lock`, `background-jobs`, `job-automation` (admin guards) |
| `landing-page/src/lib/*` shared or `components/CompanyLogo.jsx` | React pages + possibly server imports | `npm run test:frontend`, related backend tests, `npm run build:frontend` |
| `data/*.json` or Mongo schemas | Persistence, all reads, startup backfill | `data-integrity`, relevant store tests, `api-smoke` |
| `lib/env.js` / startup code | Local dev, Docker, tests, production | `lint`, `api-smoke`, full regression |

## 5. Dependency rules enforced/checked by tooling

- **Circular imports in `lib/`**: forbidden; `npm run lint` fails with the cycle path.
- **Unresolved relative imports**: forbidden; `npm run lint` fails.
- **Duplicate Express routes**: forbidden; `npm run lint` fails.
- **Stale API inventory**: forbidden; CI fails `npm run docs:api:check` when routes change without regenerating `API_INVENTORY.md`.
- **New test file missing from CI**: prevented because `scripts/run-tests.mjs` discovers `test/*.test.js` and `landing-page/src/**/*.test.js` automatically.
- **Unmapped code change**: `scripts/test-related.mjs` falls back to the full regression suite rather than running nothing.

## 6. Maintaining this document

Update this file in the same PR when you:
1. Add/remove a feature, route group, module group or shared helper.
2. Change a module with fan-in ≥4.
3. Add a new data store or change an existing schema.
4. Add a test file that should be listed as a primary test.
5. Change CI commands or test tiers.

Review this map at least once per release and whenever an incident reveals a missing dependency.
