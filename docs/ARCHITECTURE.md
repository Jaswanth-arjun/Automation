# HAMZOOH Architecture Analysis

> Last reviewed: 2026-12-29. Companion documents: `MODULAR_STRUCTURE.md` (current modular layout, module purposes and moved-file map), `FEATURE_DEPENDENCY_MAP.md`, `QA_TESTING.md`, `FEATURE_WORKFLOW.md`, `API_INVENTORY.md`, `TEST_EXECUTION_REPORT.md`, `RISKS_AND_RECOMMENDATIONS.md`.

> **Structural update (2026-12-29):** `server.js` is now a compact composition root. Backend feature code lives under `backend/src/modules/<feature>/` (`services/`, `routes/`, `index.js`); cross-feature services are under `backend/src/shared/services/` and utilities under `backend/src/shared/utils/`; legacy `lib/` files are compatibility re-export shims. The React app is grouped under `landing-page/src/features/<feature>/` with shared UI in `shared/components/` and shared pure logic in `src/lib/`. The sections below describe the original areas; use **MODULAR_STRUCTURE.md** for canonical paths, module responsibilities and the old→new file mapping. Registered endpoints remain **186** and are generated from the canonical module route files into `API_INVENTORY.md`.

## 1. System in one view

HAMZOOH is a job-search co-pilot made of four runnable parts in one repository:

| Part | Location | Runtime | Role |
| --- | --- | --- | --- |
| API + legacy dashboard server | `server.js` | Node.js 22, Express 5, built-in `http` + `ws` | Serves REST/WebSocket API, static legacy UI from `public/`, orchestrates background work |
| React dashboard | `landing-page/` | React 18, React Router 7, Vite | Main user UI; builds to `landing-page/dist/`; dev server proxies `/api`, `/uploads`, `/linkedin-api` to port 3000 |
| Chrome extension | `extension/` | Manifest V3 + `puppeteer-core` (CDP) | "Hamzooh Apply": fills and submits job application forms after user approval |
| Background scripts | `scripts/` | Node.js | Job feed collection, digest mail, employee sync, data migration, dev helpers |

Deployment configuration in the repo:
- `Dockerfile`: `node:20-slim` + Chromium, `npm install --omit=dev`, starts `node server.js`, port 3000.
- `docker-compose.yml`: `linkedin-automation` container plus a separate `freellmapi` gateway container. Volumes: `/app/data`, `/app/sessions`, `/app/.chrome-data`. No CI/CD pipeline existed before this change.
- Frontend hosting is not defined in this repo. The Express server serves `public/` (legacy `index.html`, `admin.html`), not `landing-page/dist/`; the React app is built and hosted separately or run with Vite. Treat the API as the contract between them.

## 2. Backend structure

`server.js` is the composition root (~8,640 lines, 140 routes). It imports 45 modules from `lib/` and three shared frontend modules (`landing-page/src/lib/atsScore.js`, `jobIdentity.js`, `referralEmail.js`), so frontend and backend literally execute the same scoring/normalisation code. `lib/` holds 70 modules; additional route groups are registered by `lib/job-automation-routes.js` and `lib/billing/routes.js`, giving **184 registered endpoints** (see `API_INVENTORY.md`).

### 2.1 Backend module groups

| Area | Modules | Responsibility |
| --- | --- | --- |
| Job feed and discovery | `lib/job-feed/*` (collector, discovery, providers, providers-extended, normalize, extractor, verifier, http, company-registry, company-import, career-portal, pipeline, background-jobs, it-roles), `lib/job-scheduler.js` | Collect jobs from ATS feeds/career portals, normalise, dedupe, verify, review queue, schedule daily digest |
| Job import and logo | `lib/job-import.js`, `lib/avature.js`, `lib/company-domain.js`, `lib/company-logo-resolver.js`, `lib/jobs-store.js`, `landing-page/src/lib/companyLogo.js`, `landing-page/src/components/CompanyLogo.jsx` | Paste-a-link import (LinkedIn, Greenhouse, Lever, Workday, Zoho, Avature), company domain/logo resolution, job JSON persistence |
| Job matching and digest | `lib/job-digest/*` (matcher, service, store, mailer, email, time), `lib/job-cache.js`, `lib/job-analysis.js`, `landing-page/src/lib/jobMatch.js`, `jobRanking.js`, `matchScore.js`, `atsScore.js`, `keyword-audit.js` | Rank jobs for a profile, compute ATS/match scores, send daily digests |
| Applications / auto-apply | `lib/application-tasks.js`, `lib/auto-apply-engine.js`, `lib/apply-intelligence.js`, `lib/blueprint-engine.js`, `lib/answer-memory.js`, `lib/vault-manager.js`, `lib/user-lock.js`, `lib/vision-agent.js`, `lib/gpt6-vision-engine.js`, `extension/*` | Application task state machine, answer vault, form-filling rules, server-side and extension-assisted submission with approval gate |
| Resume and cover letter | `lib/resume-pdf.js`, `lib/resume-sections.js`, `lib/cover-letter.js`, `lib/cover-letter-pdf.js`, `lib/tailor_reports` storage in `server.js` | Tailored resume/cover letter generation and PDF rendering |
| AI | `lib/model-router.js`, `lib/ai-provider.js`, `lib/advanced-ai-engine.js`, `lib/ai-failure.js`, `lib/rag-assistant.js`, `lib/rag-assistant-engine.js` | Model selection/tiering, provider fallbacks, budgets, failure classification, RAG assistant |
| LinkedIn outreach | `lib/session-manager.js`, `lib/chrome-profile.js`, `lib/bot-engine.js`, `lib/tracker-engine.js`, `lib/referral-campaign-engine.js`, `lib/alumni.js`, `lib/campaign-store.js`, `lib/email-discovery.js`, `lib/employee-directory.js`, `lib/linkedin-*.js`, `lib/live-view.js` | Per-user Chrome sessions, campaigns, connections tracking, employee directory, same-college alumni step, live view |
| Billing and identity | `lib/billing/*` (plans, entitlements, razorpay, store, routes), `lib/admin-access.js` | Plans/entitlements, Razorpay checkout/webhooks, admin authorization |
| Persistence | `lib/db.js`, `lib/mongodb.js`, `lib/jobs-store.js`, file-backed stores in `lib/job-feed`, `lib/job-digest`, `lib/billing` | JSON files under `data/` by default; MongoDB via Mongoose when `MONGODB_URI` is set; JSON fallback if Mongo is absent or fails |

### 2.2 Cross-cutting server middleware and globals

Order in `server.js` matters:
1. CORS headers, `express.json({limit:'15mb'})` (keeps `req.rawBody` for Razorpay webhook verification).
2. `aiMaintenanceMiddleware()` — replaces raw provider/key errors with a maintenance notice so users never see provider messages.
3. Security headers (`nosniff`, `X-Frame-Options: SAMEORIGIN`, referrer policy, permissions policy).
4. Static files: `public/` and `/uploads`.
5. `AsyncLocalStorage` request context for billing tier and Gmail mailbox ownership; every `/api` request resolves the user here.
6. `registerBillingRoutes(app)` then `registerJobAutomationRoutes(app, ...)`.
7. Route handlers, then `/api` 404 JSON fallback, then `app.listen` with port retry.

Global state that is easy to break:
- User resolution/tier context (`resolveUser`, `accessForUser`) decides plan limits and mailbox ownership for every API call.
- `sessionManager`, campaign engine and Chrome profiles are process-level singletons.
- Background timers in `server.js` (auto status sync every 15 min, initial sync at 15 s, silent-task sweep every 30 s) and `startJobScheduler()` on listening.
- Startup writes: legacy owner backfill for connections/campaigns and `campaignStore.reconcileAfterRestart()`.

QA test switches added (all default to existing production behaviour):
- `HAMZOOH_TEST_MODE=true` — skips `.env` loading, startup data writes, campaign reconcile and MongoDB connection.
- `HAMZOOH_SKIP_DOTENV=true` — skips `.env` only.
- `AUTO_SYNC_ENABLED=false` — disables the 15-minute/initial status-sync timers.

### 2.3 Data models and stores

Mongo schemas in `lib/mongodb.js`: `Candidate`, `Campaign`, `Connection`, `Job`, `Broadcast`, `AnswerMemory`, `ApplicationTask`, `AiUsage` (`strict:false` so extra fields are preserved).

JSON stores under `data/` (local/fallback persistence):

| File | Content |
| --- | --- |
| `jobs.json` | Published/imported jobs (role, company, filters, skills, applyLink, description, jobDetails, logo, source, ingestion metadata) |
| `job-sources.json` | Company/source registry for job collection |
| `job-feed/`, `digests/` | Feed review queue/state and digest state/records |
| `campaigns.json`, `connections.json`, `sent_emails.json`, `sent_broadcasts.json` | LinkedIn outreach and mail history |
| `employees.json`, `employee_discovery.json`, `candidates.json` | Employee directory, discovery state, candidates |
| `answer_memory.json`, `user_vault.json`, `application_tasks.json`, `application_blueprints.json`, `master-resume.json`, `tailor_reports.json`, `company-contacts-import.csv`, `linkedin-company-slugs.json`, `gender-cache.json` | Answers, vault, apply tasks/blueprints, resume master, reports, imports |
| `billing/`, `gmail_tokens.json`, `ai_usage.json` | Billing records, Gmail tokens (credentials — never log), AI usage |

`lib/jobs-store.js` uses `JOBS_FILE` env override and atomic temp-file writes. No formal migration framework exists; `scripts/migrate-to-mongo.mjs` is the only migration script, and schema changes are additive.

### 2.4 Frontend structure

React routes in `landing-page/src/App.jsx`:
- Public: `/` (Landing), `/auth`, `/auth/callback`.
- Protected `/dashboard` layout: index Dashboard, `jobs`, `jobs/:id`, `saved`, `profile`, `resume`, `applications`, `apply/:jobId`, `mail`, `linkedin`, `subscription`, `post-jobs` (admin jobs).
- `/admin/*` redirects to the legacy admin panel (`/admin` on Express serves `public/admin.html`).

Frontend `src/lib/` holds API client, local stores and pure logic (matching, ATS score, job identity, company logo, resume ordering, etc.). Two pure tests existed before this change (`JobAnalyzerModal.helpers.test.js`, `jobTitle.test.js`) but were not run by `npm test`. No frontend lint or component test setup exists; Vite build is the only compile gate.

### 2.5 Chrome extension

`manifest.json` (MV3), `background.js` (service worker, tab management, CDP input), `agent.js`, `auto-trigger.js`, `bridge.js`, `filler.js` (7,087 lines; form detection, field filling, answer cards, review overlay and submit confirmation), `test-runner.html/js`. It talks to the dashboard via `postMessage` and to the backend through extension routes (`/api/extension/*`) plus the vault API.

### 2.6 API surface (summary)

184 endpoints total:
- `server.js` 140: `/api/applications/*` (25), `/api/campaigns/*` (9), `/api/ai/*` (8), `/api/employees/*` (8), `/api/linkedin/*` (8), `/api/vault/*` (7), `/api/emails/*` (6), `/api/jobs/*` (6), `/api/answer-memory/*` (5), `/api/gmail/*` (4), `/api/auth/*` (3), `/api/auto-apply*` (3), `/api/candidates/*` (3), plus admin, agent, blueprints, config, cover-letter, extension, external-job, resume, train-link, status, analytics, ats, chat, company-logo, connections, contact, dashboard, logs, rag, referral, reply, send-email, start, stop, sync-status, tailor-reports, threads and `/`, `/admin`.
- `lib/job-automation-routes.js` 32: `/api/admin/job-feed/*` (23), digest/user endpoints under `/api/me/*`, plus admin review/company/discovery/pipeline APIs.
- `lib/billing/routes.js` 12: `/api/admin/billing/*` (12, admin) and `/api/subscription/*` (5), `/api/plans`, `/api/razorpay/*`.

Admin endpoints are guarded by `requireAdmin` (`ADMIN_API_KEY` header, admin session, or local `ADMIN_DEV_BYPASS` only on loopback). Full list with methods, paths and source lines: `API_INVENTORY.md`.

## 3. Feature dependency overview

```
Job collection / discovery ──► normalize + dedupe ──► jobs.json ──► Jobs UI ──► JobDetail / JobAnalyzer
        │                                               ▲                 │
        └──► review queue ──► admin review ─────────────┘                 ├──► saved jobs
                                                                          ├──► auto-apply task ──► extension/filler.js ──► submission
Company logo resolver ◄── company-domain + companyLogo.js ◄───────────────┤
Job import (Avature/ATS) ──► job-import + jobs-store ─────────────────────┘
Resume tailoring / PDF + cover letter ◄── profile + master resume ──► auto-apply / applications
AI model router ◄── every AI feature (analysis, tailoring, assistant, mail, vision, RAG)
Billing entitlements ──► AI tier, feature limits, subscription UI
Admin access ──► job-feed admin, billing admin, legacy /admin
LinkedIn session manager + Chrome profiles ──► campaigns ──► tracker ──► live view
```

Exact dependency tables and change-impact rules are in `FEATURE_DEPENDENCY_MAP.md`.

## 4. Existing testing and deployment setup (baseline)

Before this QA change:
- Tests: 27 backend files wired explicitly in `npm test` (260 tests, passing); `test/company-domain.test.js` and the two frontend pure tests passed separately (17 tests) but were omitted; `test/filler-browser.test.js` (11 browser tests, ~5 minutes) was omitted and had 3 latent failures caused by consent-checkbox filling.
- No lint, type check, CI workflow, API contract inventory, smoke test or data-integrity test.
- No database migration tests; persistence tests used temp files.
- Risk: hand-maintained test list meant new test files could be silently skipped.

After this QA change, see `QA_TESTING.md` and `TEST_EXECUTION_REPORT.md`.

## 5. Coupling and risk hotspots

| Hotspot | Why risky | Guard added |
| --- | --- | --- |
| `server.js` (8.6k lines, 140 routes, globals) | Any edit can shift/break unrelated endpoints; startup side effects touch data | API inventory + smoke test + full regression on changes |
| `landing-page/src/lib/*` imported by server and frontend | Changing scoring/identity/logo logic changes both UI and backend behaviour | Shared pure tests (`company-domain`, `job-import`, `ats-score`, `company-logo`) + related-test selector |
| `lib/jobs-store.js` / `data/jobs.json` | Every job surface reads it; hand edits can corrupt JSON or duplicate links | Atomic store tests + data integrity test |
| `lib/job-feed/normalize.js`, `company-domain.js`, `job-feed/http.js` | Highest fan-in (10, 6, 6 importers) | Import-aware test selection; unit/integration suites |
| `lib/model-router.js` + AI engines | Changing routing affects every AI feature and cost | `model-tier-routing`, `ai-failure`, `rag-assistant-engine`, `job-analysis` tests |
| `extension/filler.js` | 7k-line DOM automation shared by all ATS flows; real-world regressions only show in browser tests | 11 browser E2E tests now runnable via `npm run test:e2e` and in CI |
| Auth/admin middleware (`admin-access.js`, billing entitlements, `resolveUser`) | One bug exposes admin data or breaks all users | API smoke checks admin 401; route tests cover billing/entitlements |
| Startup timers / background sync | Tests or scripts can trigger browsers or write live files | `HAMZOOH_TEST_MODE` + `AUTO_SYNC_ENABLED=false` isolation |

## 6. Architecture rules for future changes

- **Frontend layout:** feature UI lives under `landing-page/src/features/<feature>/` (`pages/`, `components/`, `services/`, `utils/`, `index.js`); cross-feature UI in `landing-page/src/shared/components/`, shared HTTP in `landing-page/src/shared/lib/httpClient.js`, and cross-stack pure logic in `landing-page/src/lib/`.

1. Keep `server.js` as the composition root; add new domain logic in `backend/src/modules/<feature>/` (services + routes + `index.js`), not inline in routes. Truly reusable cross-feature backend code belongs in `backend/src/shared/services/` or `backend/src/shared/utils/`.
2. Route groups belong in `backend/src/modules/<feature>/routes/index.js` (or a feature route file) registered from `server.js` via a `register*Routes(app)` function. Add every new route source to `scripts/lint.mjs` and `scripts/api-inventory.mjs`, and regenerate `docs/API_INVENTORY.md`.
3. Do not import `server.js` from feature or shared modules. Keep `lib/` compatibility shims thin; canonical modules import each other directly. Relative imports must stay resolvable and circular dependencies are forbidden (`npm run lint` enforces this).
4. Preserve response shapes: JSON errors stay `{ error, code? }`; list endpoints return arrays unless already wrapped. New fields are additive; existing fields are never renamed or removed without a versioned migration.
5. Data changes are additive and backwards compatible. Read old records defensively (defaults for missing fields) and use atomic writes (`lib/jobs-store.js` pattern) for JSON stores.
6. No duplicate business logic: reuse `job-import.js`, `company-domain.js`, `jobIdentity.js`, `atsScore.js` rather than re-implementing parsing/scoring.
7. Shared state changes require the change-impact checklist in `FEATURE_DEPENDENCY_MAP.md` and the workflow in `FEATURE_WORKFLOW.md`.
