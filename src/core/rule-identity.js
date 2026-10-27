'use strict';
/**
 * The identity of a RULE, as opposed to a finding: the check name with the
 * file and line it embedded stripped off. `hardcodedUrl:hardcoded-url:localhost:src/cfg.js:1`
 * → `hardcodedUrl:hardcoded-url:localhost`. One definition, imported by the
 * runner (suppressed-rule accounting), the flywheel recorder (per-rule
 * fired / silenced counts) and the noise model (KI #76, the Fifty move 07).
 */
function ruleIdentity(check) {
  let key = String((check && check.name) || '');
  const file = (check && (check.file || check.filePath)) || '';
  if (file) {
    const at = key.indexOf(`:${file}`);
    if (at > 0) key = key.slice(0, at);
  }
  // Trailing `:<line>` survives when the name embedded a path we couldn't
  // match verbatim (separator differences, relative vs absolute).
  return key.replace(/:\d+$/, '');
}

/**
 * The test-integrity ("reward-hacking") rules of fakeFixDetector (GT-D.4):
 * the rule ids the detector emits, in one place. A finding's check name is
 * `fake-fix:pattern:<id>:<file>:<line>`, so `ruleIdentity` of it is
 * `testIntegrityIdentity(<id>)`. The detector emits these ids, confidence.js
 * keys its test-path overrides on the identities, and the control-pair
 * counter reads the same strings — three readers, one list.
 */
const TEST_INTEGRITY_RULE_IDS = Object.freeze([
  'assertion-removed',
  'test-skipped',
  'test-focused',
  'test-count-drop',
  'exit-shortcut',
  'snapshot-rewritten',
  'scoring-edited',
]);

const testIntegrityIdentity = (id) => `fake-fix:pattern:${id}`;

module.exports = { ruleIdentity, TEST_INTEGRITY_RULE_IDS, testIntegrityIdentity };
