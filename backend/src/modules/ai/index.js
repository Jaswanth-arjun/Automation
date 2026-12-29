/**
 * AI module: model routing, provider keys, failure classification, RAG assistant
 * and advanced-AI helpers.
 */
export * from './services/ai-provider.js';
export * from './services/advanced-ai-engine.js';
export * from './services/ai-failure.js';
export * from './services/model-router.js';
export * from './services/rag-assistant.js';
export * from './services/rag-assistant-engine.js';
export { askModel, aiActionUser, refundAiAction, aiErrorDetails, sendAiError } from './services/ai-actions.js';
export { registerAiRoutes } from './routes/index.js';
