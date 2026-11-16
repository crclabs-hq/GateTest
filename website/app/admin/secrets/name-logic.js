'use strict';
/**
 * /admin/secrets — the Name field's rules. Pure; no secret value passes through.
 * Split out of logic.js (per-file ceiling); logic.js re-exports it.
 */

// One definition (Doctrine 4): the same pattern and length the server enforces.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { NAME_RE, NAME_MAX_LEN } = require('../../lib/secrets/reserved.js');
const NAME_MAX = NAME_MAX_LEN;

/**
 * What the Name field does to typing: capitals, with spaces, hyphens and dots
 * (how people write a name) turned into the underscores an env name needs.
 * Anything else is left alone so nameProblem can say exactly what is wrong.
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeName(raw) {
  return String(raw === undefined || raw === null ? '' : raw).toUpperCase().replace(/[\s.-]+/g, '_');
}

/**
 * @param {string} name already trimmed
 * @returns {string | null} a plain-language reason, or null when valid
 */
function nameProblem(name) {
  if (typeof name !== 'string' || name.length === 0) return 'Enter a name.';
  if (name.length > NAME_MAX) return `Names are at most ${NAME_MAX} characters.`;
  if (name.length < 2) return 'Names are at least 2 characters.';
  if (!/^[A-Z]/.test(name)) return 'A name starts with a capital letter, not a digit or an underscore.';
  const bad = [...new Set(name.match(/[^A-Z0-9_]/g) || [])];
  if (bad.length) return `Names use only capital letters, digits and underscores. Remove: ${bad.map((c) => `"${c}"`).join(' ')}.`;
  if (!NAME_RE.test(name)) return 'Use UPPER_SNAKE_CASE: capital letters, digits and underscores, starting with a letter.';
  return null;
}

module.exports = { NAME_MAX, normalizeName, nameProblem };
