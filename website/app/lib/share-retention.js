'use strict';
/**
 * How long a free-scan share link keeps its result — the ONE definition.
 * lib/share-token.js refuses a token older than this; /playground prints it
 * ("This link keeps the result for 48 h") from here rather than typing the
 * number (Doctrine #7, onboarding PR 3), so the sentence cannot drift from
 * the check. Client-safe: no Node imports.
 */
const SHARE_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/** The same window as words: "48 h". */
const SHARE_RETENTION = `${SHARE_MAX_AGE_MS / 3_600_000} h`;

module.exports = { SHARE_MAX_AGE_MS, SHARE_RETENTION };
