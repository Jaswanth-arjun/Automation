# Modular Architecture & Moved-File Map

> Last updated: 2026-12-29. This document describes the feature-isolated layout introduced without changing API contracts, persistence schemas, authentication, environment variables or UI workflows.

## 1. Repository shape

```
D:\\Automation
├─ server.js                          # Composition root: process wiring, middleware, module registration, WS + startup + listen
├─ backend/src/
│  ├─ modules/<feature>/              # Feature modules (services/, routes/, index.js)
│  ├─ shared/services/                # Cross-cutting services used by >1 feature (db, auth context, AI/feed helpers, etc.)
│  └─ shared/utils/                   # Small pure helpers (HTML escaping, request identity)
├─ landing-page/                      # Frontend root (Vite + React 18)
│  └─ src/
│     ├─ features/<feature>/          # Feature UI: pages/, components/, services/, utils/, index.js
│     ├─ shared/components/           # Cross-feature UI (layout, navigation, assistant, modals, loaders)
│     ├─ shared/lib/httpClient.js     # Shared HTTP client
│     ├─ lib/                         # Shared pure logic (also imported by backend/tests)
│     ├─ App.jsx / main.jsx           # Router + app bootstrap
│     └─ style.css                    # Global stylesheet
├─ lib/                               # Compatibility shims only (re-export canonical modules)
├─ extension/                         # Chrome MV3 extension (unchanged)
├─ public/, data/, test/, scripts/, docs/
```

## 2. Backend modules and responsibilities

| Module | Location | Responsibility |
| --- | --- | --- |
| LinkedIn Automation | `backend/src/modules/linkedin-automation/` | Session manager, campaign store/engines, tracker/bot engines, live view, runtime state/broadcast wiring, LinkedIn job link/domain/session guards, 25 LinkedIn/campaign routes |
| Billing | `backend/src/modules/billing/` | Plans/entitlements, Razorpay checkout + webhooks, billing store, subscription/webhook/admin routes |
| Jobs | `backend/src/modules/jobs/` | Jobs JSON store, posting CRUD/import/logo routes, employee directory persistence/routes, job-feed collector/discovery/normalize/providers/pipeline, scheduler, background job helpers, job-page reader |
| Job Digest | `backend/src/modules/job-digest/` | Digest matching, email/mailer rendering, digest service, persisted digest profiles/settings |
| Applications | `backend/src/modules/applications/` | Application task state machine, vault/answer memory, apply intelligence, server auto-apply/blueprint/vision engines, extension/autonomous/vault routes |
| Resume | `backend/src/modules/resume/` | Resume PDF/sections, cover-letter generation/PDF, keyword completion, tailoring engine (ATS repair, restore, one-page fit, stored tailor reports), resume/cover-letter/ATS routes |
| Mail | `backend/src/modules/mail/` | Gmail OAuth/mailbox storage, Gmail REST API operations, mail signal analysis, draft templates, sent-email persistence, mail/referral/send-email routes |
| Auth | `backend/src/modules/auth/` | Email OTP sign-in and Google identity login URL routes |
| Admin | `backend/src/modules/admin/` | Admin shell/dashboard routes, candidate directory persistence/batch summaries, broadcast email routes/templates, mounts admin OTP gate |
| AI | `backend/src/modules/ai/` | Model router/provider/tiering, failure classification/maintenance middleware, RAG/Copilot engines, AI action helpers, RAG/chat/usage/model routes |

Shared backend services live in `backend/src/shared/services/` (database/Mongo, admin access, company domain/logo/discovery, employee directory, alumni/email discovery, job analysis/cache/import, avature/workday adapters, Chrome profile/path, user lock, realtime broadcasts, request context, env) and `backend/src/shared/utils/`.

### Compatibility shims

Every file under `lib/` is now a thin re-export (plus default re-exports where needed, e.g. `blueprint-engine.js`, `rag-assistant-engine.js`, `vision-agent.js`) so existing tests, scripts and external callers keep working. Canonical modules import each other directly with relative module paths; new code should import from `backend/src/modules/<feature>/index.js` or the owning service.

## 3. Frontend features and responsibilities

| Feature | Location | Pages / main parts | Shared/feature logic |
| --- | --- | --- | --- |
| Landing | `landing-page/src/features/landing/` | Landing page + CSS/scroll effects | Walkthrough animations, frame lift, auth live badge, resume tailoring demo |
| Auth | `landing-page/src/features/auth/` | Auth, AuthCallback | AuthProvider/session hook, post-login redirect helper |
| Dashboard | `landing-page/src/features/dashboard/` | Dashboard | Activity table/drawer, activity store |
| Jobs | `landing-page/src/features/jobs/` | Jobs, JobDetail, SavedJobs, AdminJobs | JobCard, JobAnalyzerModal*, MatchScore, jobTitle, job/admin/saved stores, ownership/tracker helpers |
| Applications | `landing-page/src/features/applications/` | Apply, Applications | ApplyOptionsModal, AutoApplyTaskPanel, lifecycle/narrative helpers |
| Profile & Resume | `landing-page/src/features/profile/` | Profile, Resume | Profile/answer modals, cover-letter modal, resume order/templates, cover-letter PDF, job profile section |
| Mail | `landing-page/src/features/mail/` | MailAutomation | ConnectAccounts, mail signal helpers |
| LinkedIn Automation | `landing-page/src/features/linkedin-automation/` | LinkedInAutomation, LiveAutomationView, CampaignStatus | `services/linkedinApi.js`, connection note + live automation state utils |
| Billing | `landing-page/src/features/billing/` | Subscription | PricingSection, billing helper |

`landing-page/src/shared/components/` holds cross-feature UI (DashboardLayout, Sidebar, TopNav, MobileNav, assistant/RAG components, maintenance notice, empty state, avatar, logo, loader). `landing-page/src/lib/` holds shared pure modules kept there because the backend and/or tests import them directly or multiple features depend on them (`api.js`, `accountStorage.js`, `atsScore.js`, `companyLogo.js`, `connectStatus.js`, `educationYears.js`, `jobIdentity.js`, `jobMatch.js`, `jobRanking.js`, `keyword-audit.js`, `maintenance.js`, `mockData.js`, `referralEmail.js`, `timeAgo.js`). `shared/lib/httpClient.js` is the single frontend HTTP client.

## 4. Import and dependency rules

1. `server.js` is the composition root only: it wires process lifecycle, middleware, WebSocket handling, startup/backfill and calls each feature's `register*Routes(app)`. No feature route logic should be added back to `server.js`.
2. Backend feature code lives under `backend/src/modules/<feature>/`; cross-feature reusable services go to `backend/src/shared/services/` only when genuinely shared. Feature modules must not import `server.js`.
3. Request-scoped tier/mailbox context is shared via `backend/src/shared/services/request-context.js` (`aiTierStorage`, `gmailMailboxStorage`), not per-module AsyncLocalStorage instances.
4. Keep the old `lib/` paths as compatibility shims; add new canonical imports instead of growing shims.
5. Frontend feature code lives under `landing-page/src/features/<feature>/` with `pages/`, `components/`, `services/`, `utils/` and `index.js`; cross-feature UI belongs in `shared/components/`; shared pure logic stays in `src/lib/`.
6. Cross-stack pure modules remain in `landing-page/src/lib/` because the backend imports them directly; do not duplicate their logic in feature folders.
7. Route files must be listed in `scripts/lint.mjs` (`routeSources`) and `scripts/api-inventory.mjs` (`SOURCES`). Any route change requires `npm run docs:api`.
8. Run `npm run lint`, `npm run docs:api:check`, `npm run build:frontend` and `npm test` after structural changes.

## 5. Backend moved-file mapping (`lib/` → canonical module)

| Old path | New canonical path |
| --- | --- |
| `lib/admin-access.js` | `backend/src/shared/services/admin-access.js` |
| `lib/advanced-ai-engine.js` | `backend/src/modules/ai/services/advanced-ai-engine.js` |
| `lib/ai-failure.js` | `backend/src/modules/ai/services/ai-failure.js` |
| `lib/ai-provider.js` | `backend/src/modules/ai/services/ai-provider.js` |
| `lib/alumni.js` | `backend/src/shared/services/alumni.js` |
| `lib/answer-memory.js` | `backend/src/modules/applications/services/answer-memory.js` |
| `lib/application-tasks.js` | `backend/src/modules/applications/services/application-tasks.js` |
| `lib/apply-intelligence.js` | `backend/src/modules/applications/services/apply-intelligence.js` |
| `lib/auto-apply-engine.js` | `backend/src/modules/applications/services/auto-apply-engine.js` |
| `lib/avature.js` | `backend/src/shared/services/avature.js` |
| `lib/billing/entitlements.js` | `backend/src/modules/billing/services/entitlements.js` |
| `lib/billing/plans.js` | `backend/src/modules/billing/services/plans.js` |
| `lib/billing/razorpay.js` | `backend/src/modules/billing/services/razorpay.js` |
| `lib/billing/routes.js` | `backend/src/modules/billing/routes/index.js` |
| `lib/billing/store.js` | `backend/src/modules/billing/services/store.js` |
| `lib/blueprint-engine.js` | `backend/src/modules/applications/services/blueprint-engine.js` |
| `lib/bot-engine.js` | `backend/src/modules/linkedin-automation/services/bot-engine.js` |
| `lib/campaign-store.js` | `backend/src/modules/linkedin-automation/services/campaign-store.js` |
| `lib/chrome-path.js` | `backend/src/shared/services/chrome-path.js` |
| `lib/chrome-profile.js` | `backend/src/shared/services/chrome-profile.js` |
| `lib/company-domain.js` | `backend/src/shared/services/company-domain.js` |
| `lib/company-linkedin-discovery.js` | `backend/src/shared/services/company-linkedin-discovery.js` |
| `lib/company-logo-resolver.js` | `backend/src/shared/services/company-logo-resolver.js` |
| `lib/cover-letter-pdf.js` | `backend/src/modules/resume/services/cover-letter-pdf.js` |
| `lib/cover-letter.js` | `backend/src/modules/resume/services/cover-letter.js` |
| `lib/db.js` | `backend/src/shared/services/db.js` |
| `lib/email-discovery.js` | `backend/src/shared/services/email-discovery.js` |
| `lib/employee-directory.js` | `backend/src/shared/services/employee-directory.js` |
| `lib/env.js` | `backend/src/shared/services/env.js` |
| `lib/gpt6-vision-engine.js` | `backend/src/modules/applications/services/gpt6-vision-engine.js` |
| `lib/job-analysis.js` | `backend/src/shared/services/job-analysis.js` |
| `lib/job-automation-routes.js` | `backend/src/modules/jobs/routes/index.js` |
| `lib/job-cache.js` | `backend/src/shared/services/job-cache.js` |
| `lib/job-digest/email.js` | `backend/src/modules/job-digest/services/email.js` |
| `lib/job-digest/mailer.js` | `backend/src/modules/job-digest/services/mailer.js` |
| `lib/job-digest/matcher.js` | `backend/src/modules/job-digest/services/matcher.js` |
| `lib/job-digest/service.js` | `backend/src/modules/job-digest/services/service.js` |
| `lib/job-digest/store.js` | `backend/src/modules/job-digest/services/store.js` |
| `lib/job-digest/time.js` | `backend/src/modules/job-digest/services/time.js` |
| `lib/job-feed/background-jobs.js` | `backend/src/modules/jobs/services/feed/background-jobs.js` |
| `lib/job-feed/career-portal.js` | `backend/src/modules/jobs/services/feed/career-portal.js` |
| `lib/job-feed/collector.js` | `backend/src/modules/jobs/services/feed/collector.js` |
| `lib/job-feed/company-import.js` | `backend/src/modules/jobs/services/feed/company-import.js` |
| `lib/job-feed/company-registry.js` | `backend/src/modules/jobs/services/feed/company-registry.js` |
| `lib/job-feed/discovery.js` | `backend/src/modules/jobs/services/feed/discovery.js` |
| `lib/job-feed/extractor.js` | `backend/src/modules/jobs/services/feed/extractor.js` |
| `lib/job-feed/http.js` | `backend/src/modules/jobs/services/feed/http.js` |
| `lib/job-feed/it-roles.js` | `backend/src/modules/jobs/services/feed/it-roles.js` |
| `lib/job-feed/normalize.js` | `backend/src/modules/jobs/services/feed/normalize.js` |
| `lib/job-feed/pipeline.js` | `backend/src/modules/jobs/services/feed/pipeline.js` |
| `lib/job-feed/providers-extended.js` | `backend/src/modules/jobs/services/feed/providers-extended.js` |
| `lib/job-feed/providers.js` | `backend/src/modules/jobs/services/feed/providers.js` |
| `lib/job-feed/verifier.js` | `backend/src/modules/jobs/services/feed/verifier.js` |
| `lib/job-import.js` | `backend/src/shared/services/job-import.js` |
| `lib/job-scheduler.js` | `backend/src/modules/jobs/services/job-scheduler.js` |
| `lib/jobs-store.js` | `backend/src/modules/jobs/services/jobs-store.js` |
| `lib/keyword-completion.js` | `backend/src/modules/resume/services/keyword-completion.js` |
| `lib/linkedin-company-domains.js` | `backend/src/modules/linkedin-automation/services/linkedin-company-domains.js` |
| `lib/linkedin-job-link.js` | `backend/src/modules/linkedin-automation/services/linkedin-job-link.js` |
| `lib/linkedin-session-guard.js` | `backend/src/modules/linkedin-automation/services/linkedin-session-guard.js` |
| `lib/live-view.js` | `backend/src/modules/linkedin-automation/services/live-view.js` |
| `lib/model-router.js` | `backend/src/modules/ai/services/model-router.js` |
| `lib/mongodb.js` | `backend/src/shared/services/mongodb.js` |
| `lib/rag-assistant-engine.js` | `backend/src/modules/ai/services/rag-assistant-engine.js` |
| `lib/rag-assistant.js` | `backend/src/modules/ai/services/rag-assistant.js` |
| `lib/referral-campaign-engine.js` | `backend/src/modules/linkedin-automation/services/referral-campaign-engine.js` |
| `lib/resume-pdf.js` | `backend/src/modules/resume/services/resume-pdf.js` |
| `lib/resume-sections.js` | `backend/src/modules/resume/services/resume-sections.js` |
| `lib/session-manager.js` | `backend/src/modules/linkedin-automation/services/session-manager.js` |
| `lib/tracker-engine.js` | `backend/src/modules/linkedin-automation/services/tracker-engine.js` |
| `lib/user-lock.js` | `backend/src/shared/services/user-lock.js` |
| `lib/vault-manager.js` | `backend/src/modules/applications/services/vault-manager.js` |
| `lib/vision-agent.js` | `backend/src/modules/applications/services/vision-agent.js` |
| `lib/workday-job.js` | `backend/src/shared/services/workday-job.js` |

## 6. Frontend moved-file mapping

| Old path | New canonical path |
| --- | --- |
| `landing-page/src/components/ActivityDrawer.jsx` | `landing-page/src/features/dashboard/components/ActivityDrawer.jsx` |
| `landing-page/src/components/ActivityTable.css` | `landing-page/src/features/dashboard/components/ActivityTable.css` |
| `landing-page/src/components/ActivityTable.jsx` | `landing-page/src/features/dashboard/components/ActivityTable.jsx` |
| `landing-page/src/components/ApplyOptionsModal.jsx` | `landing-page/src/features/applications/components/ApplyOptionsModal.jsx` |
| `landing-page/src/components/AutoApplyTaskPanel.jsx` | `landing-page/src/features/applications/components/AutoApplyTaskPanel.jsx` |
| `landing-page/src/components/AutoApplyWalkthrough.css` | `landing-page/src/features/landing/components/AutoApplyWalkthrough.css` |
| `landing-page/src/components/AutoApplyWalkthrough.jsx` | `landing-page/src/features/landing/components/AutoApplyWalkthrough.jsx` |
| `landing-page/src/components/CampaignStatus.css` | `landing-page/src/features/linkedin-automation/components/CampaignStatus.css` |
| `landing-page/src/components/CampaignStatus.jsx` | `landing-page/src/features/linkedin-automation/components/CampaignStatus.jsx` |
| `landing-page/src/components/CompanyLogo.jsx` | `landing-page/src/shared/components/CompanyLogo.jsx` |
| `landing-page/src/components/CompleteProfileModal.css` | `landing-page/src/features/profile/components/CompleteProfileModal.css` |
| `landing-page/src/components/CompleteProfileModal.jsx` | `landing-page/src/features/profile/components/CompleteProfileModal.jsx` |
| `landing-page/src/components/ConnectAccounts.css` | `landing-page/src/features/mail/components/ConnectAccounts.css` |
| `landing-page/src/components/ConnectAccounts.jsx` | `landing-page/src/features/mail/components/ConnectAccounts.jsx` |
| `landing-page/src/components/CoverLetterModal.jsx` | `landing-page/src/features/profile/components/CoverLetterModal.jsx` |
| `landing-page/src/components/DashboardLayout.jsx` | `landing-page/src/shared/components/DashboardLayout.jsx` |
| `landing-page/src/components/DashboardRAGEntrance.jsx` | `landing-page/src/shared/components/DashboardRAGEntrance.jsx` |
| `landing-page/src/components/EmptyState.jsx` | `landing-page/src/shared/components/EmptyState.jsx` |
| `landing-page/src/components/FrameLift.css` | `landing-page/src/features/landing/components/FrameLift.css` |
| `landing-page/src/components/FrameLift.jsx` | `landing-page/src/features/landing/components/FrameLift.jsx` |
| `landing-page/src/components/HamsterRAGAssistant.js` | `landing-page/src/shared/components/HamsterRAGAssistant.js` |
| `landing-page/src/components/HamsterRAGAssistantPanel.jsx` | `landing-page/src/shared/components/HamsterRAGAssistantPanel.jsx` |
| `landing-page/src/components/HamsterRunner.jsx` | `landing-page/src/shared/components/HamsterRunner.jsx` |
| `landing-page/src/components/HamzoohAssistant.css` | `landing-page/src/shared/components/HamzoohAssistant.css` |
| `landing-page/src/components/HamzoohAssistant.jsx` | `landing-page/src/shared/components/HamzoohAssistant.jsx` |
| `landing-page/src/components/HmzAuthLive.jsx` | `landing-page/src/features/landing/components/HmzAuthLive.jsx` |
| `landing-page/src/components/JobAnalyzerModal.css` | `landing-page/src/features/jobs/components/JobAnalyzerModal.css` |
| `landing-page/src/components/JobAnalyzerModal.helpers.js` | `landing-page/src/features/jobs/components/JobAnalyzerModal.helpers.js` |
| `landing-page/src/components/JobAnalyzerModal.helpers.test.js` | `landing-page/src/features/jobs/components/JobAnalyzerModal.helpers.test.js` |
| `landing-page/src/components/JobAnalyzerModal.jsx` | `landing-page/src/features/jobs/components/JobAnalyzerModal.jsx` |
| `landing-page/src/components/JobAnalyzerModalV3.css` | `landing-page/src/features/jobs/components/JobAnalyzerModalV3.css` |
| `landing-page/src/components/JobAnalyzerModalV3.jsx` | `landing-page/src/features/jobs/components/JobAnalyzerModalV3.jsx` |
| `landing-page/src/components/JobCard.jsx` | `landing-page/src/features/jobs/components/JobCard.jsx` |
| `landing-page/src/components/JobMatch.css` | `landing-page/src/features/jobs/components/JobMatch.css` |
| `landing-page/src/components/JobProfileSection.jsx` | `landing-page/src/features/profile/components/JobProfileSection.jsx` |
| `landing-page/src/components/jobTitle.js` | `landing-page/src/features/jobs/utils/jobTitle.js` |
| `landing-page/src/components/jobTitle.test.js` | `landing-page/src/features/jobs/utils/jobTitle.test.js` |
| `landing-page/src/components/liveAutomationState.js` | `landing-page/src/features/linkedin-automation/utils/liveAutomationState.js` |
| `landing-page/src/components/liveAutomationState.test.js` | `landing-page/src/features/linkedin-automation/utils/liveAutomationState.test.js` |
| `landing-page/src/components/LiveAutomationView.css` | `landing-page/src/features/linkedin-automation/components/LiveAutomationView.css` |
| `landing-page/src/components/LiveAutomationView.jsx` | `landing-page/src/features/linkedin-automation/components/LiveAutomationView.jsx` |
| `landing-page/src/components/MaintenanceNotice.jsx` | `landing-page/src/shared/components/MaintenanceNotice.jsx` |
| `landing-page/src/components/MatchScore.jsx` | `landing-page/src/features/jobs/components/MatchScore.jsx` |
| `landing-page/src/components/MobileNav.jsx` | `landing-page/src/shared/components/MobileNav.jsx` |
| `landing-page/src/components/OutreachWalkthrough.css` | `landing-page/src/features/landing/components/OutreachWalkthrough.css` |
| `landing-page/src/components/OutreachWalkthrough.jsx` | `landing-page/src/features/landing/components/OutreachWalkthrough.jsx` |
| `landing-page/src/components/PawLogo.jsx` | `landing-page/src/shared/components/PawLogo.jsx` |
| `landing-page/src/components/PricingSection.css` | `landing-page/src/features/billing/components/PricingSection.css` |
| `landing-page/src/components/PricingSection.jsx` | `landing-page/src/features/billing/components/PricingSection.jsx` |
| `landing-page/src/components/ResumeTailoringDemo.css` | `landing-page/src/features/landing/components/ResumeTailoringDemo.css` |
| `landing-page/src/components/ResumeTailoringDemo.jsx` | `landing-page/src/features/landing/components/ResumeTailoringDemo.jsx` |
| `landing-page/src/components/SavedAnswersModal.jsx` | `landing-page/src/features/profile/components/SavedAnswersModal.jsx` |
| `landing-page/src/components/Sidebar.jsx` | `landing-page/src/shared/components/Sidebar.jsx` |
| `landing-page/src/components/TopNav.jsx` | `landing-page/src/shared/components/TopNav.jsx` |
| `landing-page/src/components/UserAvatar.jsx` | `landing-page/src/shared/components/UserAvatar.jsx` |
| `landing-page/src/components/VideoLoader.jsx` | `landing-page/src/shared/components/VideoLoader.jsx` |
| `landing-page/src/lib/activityStore.js` | `landing-page/src/features/dashboard/utils/activityStore.js` |
| `landing-page/src/lib/adminJobStore.js` | `landing-page/src/features/jobs/utils/adminJobStore.js` |
| `landing-page/src/lib/api.js (LinkedIn API section)` | `landing-page/src/features/linkedin-automation/services/linkedinApi.js` |
| `landing-page/src/lib/applicationLifecycle.js` | `landing-page/src/features/applications/utils/applicationLifecycle.js` |
| `landing-page/src/lib/auth.jsx` | `landing-page/src/features/auth/auth.jsx` |
| `landing-page/src/lib/autoApplyNarrative.js` | `landing-page/src/features/applications/utils/autoApplyNarrative.js` |
| `landing-page/src/lib/billing.js` | `landing-page/src/features/billing/utils/billing.js` |
| `landing-page/src/lib/connectionNote.js` | `landing-page/src/features/linkedin-automation/utils/connectionNote.js` |
| `landing-page/src/lib/coverLetterPdf.js` | `landing-page/src/features/profile/utils/coverLetterPdf.js` |
| `landing-page/src/lib/jobMatch.js` | `landing-page/src/features/jobs/utils/jobMatch.js` |
| `landing-page/src/lib/jobOwnership.js` | `landing-page/src/features/jobs/utils/jobOwnership.js` |
| `landing-page/src/lib/jobRanking.js` | `landing-page/src/features/jobs/utils/jobRanking.js` |
| `landing-page/src/lib/jobTracker.js` | `landing-page/src/features/jobs/utils/jobTracker.js` |
| `landing-page/src/lib/keyword-audit.js` | `landing-page/src/features/profile/utils/keyword-audit.js` |
| `landing-page/src/lib/mailSignals.js` | `landing-page/src/features/mail/utils/mailSignals.js` |
| `landing-page/src/lib/matchScore.js` | `landing-page/src/features/jobs/utils/matchScore.js` |
| `landing-page/src/lib/postLoginRedirect.js` | `landing-page/src/features/auth/utils/postLoginRedirect.js` |
| `landing-page/src/lib/resumeOrder.js` | `landing-page/src/features/profile/utils/resumeOrder.js` |
| `landing-page/src/lib/resumeTemplates.js` | `landing-page/src/features/profile/utils/resumeTemplates.js` |
| `landing-page/src/lib/savedJobsStore.js` | `landing-page/src/features/jobs/utils/savedJobsStore.js` |
| `landing-page/src/pages/AdminJobs.jsx` | `landing-page/src/features/jobs/pages/AdminJobs.jsx` |
| `landing-page/src/pages/Applications.css` | `landing-page/src/features/applications/pages/Applications.css` |
| `landing-page/src/pages/Applications.jsx` | `landing-page/src/features/applications/pages/Applications.jsx` |
| `landing-page/src/pages/Apply.jsx` | `landing-page/src/features/applications/pages/Apply.jsx` |
| `landing-page/src/pages/Auth.jsx` | `landing-page/src/features/auth/pages/Auth.jsx` |
| `landing-page/src/pages/AuthCallback.jsx` | `landing-page/src/features/auth/pages/AuthCallback.jsx` |
| `landing-page/src/pages/Dashboard.jsx` | `landing-page/src/features/dashboard/pages/Dashboard.jsx` |
| `landing-page/src/pages/JobDetail.jsx` | `landing-page/src/features/jobs/pages/JobDetail.jsx` |
| `landing-page/src/pages/Jobs.jsx` | `landing-page/src/features/jobs/pages/Jobs.jsx` |
| `landing-page/src/pages/Landing.css` | `landing-page/src/features/landing/pages/Landing.css` |
| `landing-page/src/pages/Landing.jsx` | `landing-page/src/features/landing/pages/Landing.jsx` |
| `landing-page/src/pages/LinkedInAutomation.css` | `landing-page/src/features/linkedin-automation/pages/LinkedInAutomation.css` |
| `landing-page/src/pages/LinkedInAutomation.jsx` | `landing-page/src/features/linkedin-automation/pages/LinkedInAutomation.jsx` |
| `landing-page/src/pages/MailAutomation.css` | `landing-page/src/features/mail/pages/MailAutomation.css` |
| `landing-page/src/pages/MailAutomation.jsx` | `landing-page/src/features/mail/pages/MailAutomation.jsx` |
| `landing-page/src/pages/Profile.css` | `landing-page/src/features/profile/pages/Profile.css` |
| `landing-page/src/pages/Profile.jsx` | `landing-page/src/features/profile/pages/Profile.jsx` |
| `landing-page/src/pages/Resume.jsx` | `landing-page/src/features/profile/pages/Resume.jsx` |
| `landing-page/src/pages/SavedJobs.jsx` | `landing-page/src/features/jobs/pages/SavedJobs.jsx` |
| `landing-page/src/pages/scroll-fx.css` | `landing-page/src/features/landing/pages/scroll-fx.css` |
| `landing-page/src/pages/Subscription.css` | `landing-page/src/features/billing/pages/Subscription.css` |
| `landing-page/src/pages/Subscription.jsx` | `landing-page/src/features/billing/pages/Subscription.jsx` |

## 7. Verified commands

- `npm run lint` — syntax, relative imports, duplicate routes, circular graph checks (all route sources).
- `npm run docs:api` / `npm run docs:api:check` — regenerates/verifies `docs/API_INVENTORY.md`.
- `npm run build:frontend` — Vite production build (JSX compile gate).
- `npm run test:api` — isolated server boot + `/api/status` contract smoke.
- `npm test` — full backend + frontend regression suite.
