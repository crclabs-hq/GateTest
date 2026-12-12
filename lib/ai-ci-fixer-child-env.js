'use strict';

/** Credentials the fixer holds for itself. Its children run the repository's own code and tests. */
const CHILD_ENV_SECRETS = /^(ANTHROPIC_[A-Z_]*|GITHUB_TOKEN|GH_TOKEN|GATETEST_GITHUB_TOKEN|GATETEST_API_KEY|CRON_SECRET|CI_FIX_RECONCILE_[A-Z_]*|[A-Z0-9_]*(?:_TOKEN|_SECRET|_API_KEY|_PRIVATE_KEY))$/;

/**
 * The environment a child process gets: ours without the AI key and any token. `git push` does not
 * need one (the checkout persists its own credential in git config), and a gate re-run needs none.
 */
function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!CHILD_ENV_SECRETS.test(k)) out[k] = v;
  return out;
}

module.exports = { childEnv, CHILD_ENV_SECRETS };
