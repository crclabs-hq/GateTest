'use strict';

/**
 * The one definition of "an AI vendor or model name in public copy", shared
 * by tests/public-copy-vendor-neutral.test.js (every public surface) and
 * tests/onboarding-copy-guard.test.js (the onboarding pages). The reasons
 * behind each allowlisted token are in the header of the vendor-neutral test.
 */

// Vendor and model names. `gpt-4`-style ids and OpenAI included so a future
// "second opinion" mention doesn't leak either.
const FORBIDDEN = /\b(claude|anthropic|fable|sonnet|opus|haiku|openai|gpt-?\d)\b/i;

// Exact substrings removed before FORBIDDEN runs, on every surface.
const GLOBAL_ALLOW = [
  // env var names / key acquisition on BYOK paths
  'ANTHROPIC_API_KEY', 'NEXT_PUBLIC_ANTHROPIC_API_KEY', 'NEXT_PUBLIC_ANTHROPIC_KEY',
  'ANTHROPIC_KEY_PRESENT', 'CLAUDE_MODEL', 'console.anthropic.com', 'api.anthropic.com', 'sk-ant-',
  // crawler user-agents (robots.ts)
  'ClaudeBot', 'Claude-Web', 'anthropic-ai',
  // file names / module ids / code paths
  'CLAUDE.md', 'claude-md', 'claudeCompliance', 'claude-compliance', 'anthropic-config', 'anthropic-version', 'claude-code',
  'ai-ci-fixer-claude', // lib/ai-ci-fixer-claude.js — the transport module's file name
];

// Code identifiers glued to other word characters (askClaude, anthropicApiUrl,
// ANTHROPIC_API_URL, claudeError) are not prose. A bare word is.
function stripIdentifiers(src) {
  return src.replace(/\w*(?:claude|anthropic)\w*/gi, (m) => (/^(?:claude|anthropic)$/i.test(m) ? m : ' '));
}

module.exports = { FORBIDDEN, GLOBAL_ALLOW, stripIdentifiers };
