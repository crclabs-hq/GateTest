'use strict';
/**
 * Rule ids that contain colons, for the ignore line (`.gatetestignore`, ignore-file.js).
 *
 * Many rules are named in segments: `taint:sink:redirect`,
 * `openapi-drift:undocumented-route:POST`. Until 2026-11-19 a line with more than
 * one colon was rejected, so such a rule could only be silenced by silencing its
 * whole module (found on a customer PR: the one working line was the module scoped
 * to a file).
 *
 * A line of three or more segments is read both ways a person copies it, and
 * neither reading counts colons to guess where the module ends:
 *   module:seg:seg     the first segment is the finding's module, the rest is the rule id
 *   seg:seg:seg        the whole line is the rule id as the report printed it
 *   *:seg:seg          the rule id, in any module
 * Either way every segment must match a whole segment of the finding's check name,
 * in order, starting at its first or second segment (the first is often the
 * module's own prefix). So `taint:sink:redirect` never silences `taint:sink:exec`.
 */

/** Same folding as ignore-file.js `_normToken`: `hardcoded-url`, `hardcoded_url` and `hardcodedUrl` are one token. */
function normSegment(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9*]/g, '');
}

/**
 * Parse the body of an ignore line that has two or more colons.
 * @param {string} body  the line without its `@glob`
 * @returns {{anyModule:boolean, segments:string[]}|{reason:string}}
 */
function parseSegmentedRule(body) {
  const parts = body.split(':').map((p) => normSegment(p.trim()));
  if (parts.some((p) => p === '')) return { reason: 'empty segment between ":" (expected "module:rule" or a rule id such as "taint:sink:redirect")' };
  const anyModule = parts[0] === '*';
  const segments = anyModule ? parts.slice(1) : parts;
  if (segments.some((p) => p.includes('*'))) return { reason: '"*" is not allowed inside a rule id (use "module" or "*:rule")' };
  return { anyModule, segments };
}

function runAt(keySegments, want, at) {
  if (want.length === 0 || at + want.length > keySegments.length) return false;
  return want.every((seg, i) => keySegments[at + i] === seg);
}

/** True when `want` appears as whole segments starting at the check name's first or second segment. */
function leads(keySegments, want) {
  return runAt(keySegments, want, 0) || runAt(keySegments, want, 1);
}

/**
 * Does a segmented rule name this finding?
 * @param {{anyModule:boolean, segments:string[]}} rule
 * @param {string} moduleToken  the finding's module, already normalised
 * @param {string} key          the finding's ruleKey or check name
 */
function segmentedRuleMatches(rule, moduleToken, key) {
  const keySegments = String(key || '').split(':').map(normSegment);
  if (rule.anyModule) return leads(keySegments, rule.segments);
  if (leads(keySegments, rule.segments)) return true;
  return moduleToken !== '' && rule.segments[0] === moduleToken && leads(keySegments, rule.segments.slice(1));
}

module.exports = { parseSegmentedRule, segmentedRuleMatches };
