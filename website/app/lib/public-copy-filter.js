'use strict';

/**
 * Generated public text (the changelog, built from commit titles) is not
 * typed by anyone, so it cannot be kept vendor-neutral by editing it. This is
 * the one test for "this text names an AI vendor, a model, or the vendor's
 * env prefix"; the changelog generator and the changelog page both import it,
 * and tests/public-copy-vendor-neutral.test.js pins it to the same word list
 * as the copy guard (tests/helpers/vendor-names.js FORBIDDEN).
 */

const VENDOR_WORD = /\b(claude|anthropic|fable|sonnet|opus|haiku|openai|gpt-?\d)\b/i;
// Identifiers glued to other word characters: CLAUDE_PROJECT_DIR, claude-skills.test.js.
const VENDOR_IDENTIFIER = /(?:^|[^a-z])(?:claude|anthropic)[_-]?\w*/i;

function namesAnAiVendor(text) {
  const s = String(text == null ? '' : text);
  return VENDOR_WORD.test(s) || VENDOR_IDENTIFIER.test(s);
}

// The retired MCP body-part metaphor in all its spellings (owner ruling
// 2026-11-13), kept out of generated public text. The one list:
// tests/mcp-plain-copy.test.js imports it; generated text that uses it is
// dropped, as with vendor names.
const RETIRED_PHRASE = /eyes[^.\n]{0,60}\bears\b|eyes-ears-hands|EyesEarsHands|\b(?:Eyes|Ears|Hands) \u2014|your eyes on/i;

function usesRetiredPhrase(text) {
  return RETIRED_PHRASE.test(String(text == null ? '' : text));
}

module.exports = { namesAnAiVendor, RETIRED_PHRASE, usesRetiredPhrase };
