/**
 * AI API routes: general RAG chat, the verified Copilot assistant, per-user AI
 * usage reporting and model/provider health + probes.
 */
import { executeModel, getUsageSummary, modelConfig, providerStatus, probeModels, routeCooldownSnapshot, keyPoolSnapshot, schedulerSnapshot, isPaidOpenAiActive } from '../services/model-router.js';
import { handleRagChat } from '../services/rag-assistant.js';
import { ragEngine, buildSystemPrompt } from '../services/rag-assistant-engine.js';
import { aiTierStorage } from '../../../shared/services/request-context.js';
import { resolveUser } from '../../billing/services/entitlements.js';
import { getTask } from '../../applications/services/application-tasks.js';
import { activeAutomationBrowser, linkedInUserId } from '../../linkedin-automation/index.js';
import { hashKey } from '../../../shared/services/job-cache.js';

function requireSessionUser(req, res) {
  const user = resolveUser(req);
  if (!user) {
    res.status(401).json({ error: 'Sign in to Hamzooh first.', code: 'SIGN_IN_REQUIRED' });
    return null;
  }
  return user;
}

export function registerAiRoutes(app) {
  // REST API Endpoints
  app.post('/api/chat', async (req, res) => {
    const { message, geminiApiKey } = req.body || {};
    if (!message || !message.trim()) {
      return res.status(400).json({ error: 'Message query is required' });
    }

    try {
      const existingBrowser = activeAutomationBrowser();
      const reply = await handleRagChat(message, geminiApiKey, existingBrowser, linkedInUserId(req, (req.body || {}).userId));
      res.json({ reply });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to process RAG chat request' });
    }
  });


  /* ─── Hamzooh Copilot — verified RAG assistant ───────────────────────────── */
  // Chat history can be long; only the last few turns are useful for grounding.
  function copilotHistory(history) {
    if (!Array.isArray(history)) return [];
    return history
      .filter((item) => item && typeof item.content === 'string' && item.content.trim())
      .slice(-6)
      .map((item) => ({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: String(item.content).slice(0, 2000),
      }));
  }

  app.post('/api/rag/chat', async (req, res) => {
    const { message, history, clientState } = req.body || {};
    const question = String(message || '').trim();
    if (!question) return res.status(400).json({ error: 'Message query is required' });

    try {
      const retrieval = ragEngine.retrieve(question, clientState || {});
      let reply = retrieval.answer;
      let model = 'verified-local';

      // Record-list answers stay deterministic so a model can never add a person
      // or a reply that does not exist. Free-form overviews get the same verified
      // facts as ground-truth context for the model.
      if (retrieval.useLLM) {
        const messages = [
          { role: 'system', content: buildSystemPrompt(retrieval).slice(0, 12000) },
          ...copilotHistory(history),
          { role: 'user', content: question },
        ];
        try {
          // Same routing as every other feature: free Nara in development, the
          // plan's OpenAI model in production, with the same scheduler/cache.
          const result = await executeModel({
            role: 'fast',
            messages,
            maxTokens: 900,
            temperature: 0.2,
            tier: aiTierStorage.getStore() === 'free' ? 'free' : 'pro',
            paid: isPaidOpenAiActive(),
            userId: resolveUser(req)?.id || '',
            cacheKey: `copilot:${resolveUser(req)?.id || ''}:${hashKey(question, retrieval.summary)}`,
            cacheTtlMs: 10 * 60 * 1000,
          });
          if (result.text && result.text.trim()) {
            reply = result.text.trim();
            model = result.model;
          }
        } catch (error) {
          // The verified local answer is already good enough; never 500 a chat.
          console.warn('[Copilot] AI unavailable, using verified local answer:', String(error?.message || error).slice(0, 160));
        }
      }

      res.json({
        reply,
        model,
        actions: retrieval.actions,
        facts: retrieval.summary,
      });
    } catch (error) {
      console.error('[Copilot] retrieval failed:', error);
      res.status(500).json({ error: error?.message || 'Copilot could not answer that question.' });
    }
  });

  /* ─── AI usage and model health ─── */

  app.get('/api/ai/usage', async (req, res) => {
    const user = requireSessionUser(req, res);
    if (!user) return;
    try {
      const taskId = String(req.query.taskId || '');
      if (taskId) {
        const task = await getTask(taskId, user.id);
        if (!task) return res.status(404).json({ error: 'Application task not found.' });
      }
      res.json({ ok: true, usage: getUsageSummary({ userId: user.id, taskId }), config: modelConfig() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/ai/models', (req, res) => {
    res.json({ ok: true, config: modelConfig(), providers: providerStatus(), cooldowns: routeCooldownSnapshot(), keyPool: keyPoolSnapshot(), scheduler: schedulerSnapshot() });
  });

  app.post('/api/ai/models/probe', async (req, res) => {
    const user = resolveUser(req);
    const result = await probeModels({ role: String(req.body?.role || 'fast'), userId: user?.id || '', paid: req.body?.paid === true });
    res.status(result.ok ? 200 : 502).json(result);
  });


}
