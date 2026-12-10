'use strict';

// GT-F.104: the AI CI fixer's worst-case dispatch estimate, one home. The
// dispatch route books it and the reconcile route settles the runner's real
// usage against it (Doctrine #4). Worst case = the fixer's 3 attempts
// (DEFAULT_MAX_ATTEMPTS), each at its 32 000-char input cap (~4 chars a token)
// and its 4096-token output cap (lib/ai-ci-fixer-claude.js).
const CI_FIX_MAX_ATTEMPTS = 3;
const CI_FIX_INPUT_TOKENS_PER_ATTEMPT = 8000;
const CI_FIX_OUTPUT_TOKENS_PER_ATTEMPT = 4096;

module.exports = {
  CI_FIX_MAX_ATTEMPTS,
  CI_FIX_INPUT_TOKENS_PER_ATTEMPT,
  CI_FIX_OUTPUT_TOKENS_PER_ATTEMPT,
  CI_FIX_ESTIMATED_INPUT_TOKENS: CI_FIX_MAX_ATTEMPTS * CI_FIX_INPUT_TOKENS_PER_ATTEMPT,
  CI_FIX_ESTIMATED_OUTPUT_TOKENS: CI_FIX_MAX_ATTEMPTS * CI_FIX_OUTPUT_TOKENS_PER_ATTEMPT,
};
