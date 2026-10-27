'use strict';
/**
 * Volatile tokens — the one definition of "text a finding message must not
 * carry because it changes between two scans of the same tree".
 *
 * A finding's identity is its message among other things
 * (`report-provenance.fingerprintFindings`, which the determinism gate and the
 * signed digest both read). A module that relays a child process's own words
 * ("ESLint could not run: (node:25976) ESLintIgnoreWarning: ...") imports the
 * child's process id, and the same tree then reports a different finding every
 * run (2026-10-21: `determinism-check` FAILED on express@023767fe — the only
 * differing line was the PID in the lint message).
 *
 * `stabilizeToolOutput` removes the tokens that are volatile by construction,
 * at the point the message is BUILT, so the console, the JSON report, the PR
 * comment and the fingerprint all read the same text. It never touches the
 * words that explain the failure — a genuinely different error still differs.
 *
 *   (node:25976)            → (node)            process id Node prefixes to warnings
 *   pid 4321 / pid=4321     → pid <pid>
 *   2026-10-21T07:12:03.4Z  → <timestamp>
 *   <project root>/x.js     → <project>/x.js    where this checkout happens to live
 *   /tmp/gt-ab12cd/x        → <tmp>/x           mkdtemp-style scratch directories
 */

const os = require('os');

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Either separator spelling matches either (a Windows path in a Linux log, and back).
function sepAgnostic(escaped) {
  return escaped.replace(/\/|\\\\/g, '[\\\\/]');
}

function replaceRoot(text, root) {
  if (typeof root !== 'string' || root.length < 2) return text;
  const trimmed = root.replace(/[\\/]+$/, '');
  if (trimmed.length < 2) return text;
  // Either separator spelling; the root itself, followed by a separator or a
  // non-path character, so `/work/app` does not eat the front of `/work/app2`.
  const re = new RegExp(`${sepAgnostic(escapeRe(trimmed))}(?![A-Za-z0-9._-])`, 'g');
  return text.replace(re, '<project>');
}

function replaceTmp(text) {
  const bases = new Set(['/tmp']);
  try { bases.add(os.tmpdir().replace(/[\\/]+$/, '')); } catch { /* error-ok — no tmpdir: the fixed /tmp spelling still applies */ }
  let out = text;
  // Longest base first: with TMPDIR=/tmp/ci-1 the fixed `/tmp` spelling
  // would otherwise eat `/tmp/ci-1` as the scratch dir and leave the real
  // one (`/tmp/ci-1/gt-ab12cd/x` → `<tmp>/gt-ab12cd/x`) volatile.
  for (const base of [...bases].sort((a, b) => b.length - a.length)) {
    if (!base) continue;
    const re = new RegExp(`${sepAgnostic(escapeRe(base))}[\\\\/][^\\s\\\\/'")\\]]+`, 'g');
    out = out.replace(re, '<tmp>');
  }
  return out;
}

/**
 * @param {string} text
 * @param {{projectRoot?: string}} [opts]
 * @returns {string}
 */
function stabilizeToolOutput(text, opts = {}) {
  let out = String(text == null ? '' : text);
  out = replaceRoot(out, opts.projectRoot);
  out = replaceTmp(out);
  out = out.replace(/\(node:\d+\)/g, '(node)');
  out = out.replace(/\bpid[ =:]+\d+/gi, 'pid <pid>');
  out = out.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<timestamp>');
  return out;
}

module.exports = { stabilizeToolOutput };
