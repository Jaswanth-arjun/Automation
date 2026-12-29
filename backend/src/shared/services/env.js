/**
 * Project environment loader.
 *
 * The repository's .env is the source of truth. A stale machine-level variable
 * (for example an expired OPENAI_API_KEY set in Windows) must not silently
 * shadow the key the project was configured with, otherwise the AI router
 * fails with an authentication error even though .env is correct.
 *
 * Imported first by server.js and by lib/model-router.js so every consumer sees
 * the same values.
 */
import dotenv from 'dotenv';

// Automated tests run with explicit environment values and must never load a
// developer's real .env (database, AI keys, mail credentials).
const skipDotenv = String(process.env.HAMZOOH_SKIP_DOTENV || '').toLowerCase() === 'true'
  || String(process.env.HAMZOOH_TEST_MODE || '').toLowerCase() === 'true';
if (!skipDotenv) {
  dotenv.config({ override: true, quiet: true });
}
