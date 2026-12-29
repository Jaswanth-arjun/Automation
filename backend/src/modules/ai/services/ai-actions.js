/**
 * AI action helpers shared by mail, resume tailoring and other text features.
 * Every call routes through the model-router so quota, cache and provider
 * failover behave the same across features.
 */
import { executeModel, isPaidOpenAiActive, AiBusyError } from './model-router.js';
import { accessFromRequest, refundFeature } from '../../billing/services/entitlements.js';
import { aiTierStorage } from '../../../shared/services/request-context.js';

/**
 * Phase A — one AI entry point for every text feature.
 *
 * `askGemini()` used to fan out to OpenAI/Radox/Nara/Gemini/NVIDIA/FreeLLM by
 * itself, so resume tailoring, cover letters and mail never touched the quota
 * counter, cache or per-provider scheduler in lib/model-router.js.
 *
 * Now every call goes through executeModel():
 *   - development (OPENAI_ENABLED=false) → free Nara pool, $0 spent,
 *   - production free plan → gpt-4o-mini, metered by guardFeature(),
 *   - production Pro plan → gpt-4.1 / vision / reasoning models,
 *   - identical prompts are de-duplicated and optionally cached.
 */
async function askModel(prompt, {
  role = 'primary',
  json = false,
  maxTokens = 3000,
  temperature = 0.1,
  cacheKey = '',
  cacheTtlMs = 0,
  userId = '',
  taskId = '',
  budget = {},
  timeoutMs = null,
} = {}) {
  const plan = aiTierStorage.getStore();
  // 'legacy' means premium billing is off (full access), so it gets the Pro
  // model in production just like a paid account.
  const tier = plan === 'free' ? 'free' : 'pro';
  const result = await executeModel({
    role,
    messages: [{ role: 'user', content: String(prompt || '') }],
    maxTokens,
    temperature,
    json,
    userId,
    taskId,
    budget,
    tier,
    ...(timeoutMs ? { timeoutMs } : {}),
    // Development: isPaidOpenAiActive() is false, so this stays on the free
    // lane. Production: the paid lane is enabled and the tier picks the model.
    paid: isPaidOpenAiActive(),
    cacheKey,
    cacheTtlMs,
  });
  return result.text;
}

/** The billing user behind the current request, or null for anonymous calls. */
function aiActionUser(req) {
  try {
    return accessFromRequest(req).user || null;
  } catch {
    return null;
  }
}

/** Give a metered AI credit back when the request never produced a result. */
function refundAiAction(req, featureKey) {
  const user = aiActionUser(req);
  if (user) refundFeature(user, featureKey, 1);
}

/**
 * Map an AI/provider error to the HTTP status + JSON body callers expect.
 * Shared by the synchronous routes and the background resume-tailoring job so
 * both paths report the same busy/allowance/validation failures.
 * Never leaks a provider message or a raw 500 for capacity problems; 503 +
 * Retry-After lets the dashboard retry smoothly instead of showing a crash.
 */
function aiErrorDetails(err, fallbackMessage = 'The AI engine is unavailable right now.') {
  const busy = err?.code === 'AI_BUSY'
    || err?.code === 'AI_PROVIDERS_FAILED'
    || err?.code === 'NO_AI_PROVIDER'
    || err?.status === 503
    || err instanceof AiBusyError;
  const budget = err?.code === 'AI_BUDGET_EXCEEDED';
  if (busy || budget) {
    const retryAfterMs = Number(err?.retryAfterMs) || (busy ? 8000 : 60000);
    return {
      status: busy ? 503 : 429,
      retryAfterMs,
      payload: {
        error: busy
          ? 'The AI engine is busy right now. Please retry in a few seconds.'
          : 'This application has used its AI allowance for now.',
        code: busy ? 'AI_BUSY' : 'AI_BUDGET_EXCEEDED',
        retryAfterMs,
      },
    };
  }
  const status = Number(err?.status);
  return {
    status: status >= 400 && status < 600 ? status : 500,
    payload: { error: err?.message || fallbackMessage },
  };
}

function sendAiError(res, err, fallbackMessage = 'The AI engine is unavailable right now.') {
  const info = aiErrorDetails(err, fallbackMessage);
  if (info.retryAfterMs) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(info.retryAfterMs / 1000))));
  return res.status(info.status).json(info.payload);
}


export { askModel, aiActionUser, refundAiAction, aiErrorDetails, sendAiError };
