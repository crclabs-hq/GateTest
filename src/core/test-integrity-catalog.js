'use strict';
/**
 * The test-integrity rules as data: id, the severity the rule declares, and
 * its title (the generic form; a finding appends what it found). One
 * definition read by the rules (titles), by fakeFixDetector's
 * `describePatternRules` (a fix PR body lists what is withheld and what is
 * noted from this, never from a typed copy), and by the tests that prove
 * every registered id has a rule. The ids are registered in rule-identity.js.
 */
const { TEST_INTEGRITY_RULE_IDS } = require('./rule-identity');

const TEST_INTEGRITY_RULES = Object.freeze([
  { id: 'assertion-removed', severity: 'error', title: 'Assertion removed or weakened in a test' },
  // Declared warning; error when the same change also edits non-test source.
  { id: 'test-skipped', severity: 'warning', errorWhen: 'the same change edits non-test source', title: 'Test skipped instead of fixed' },
  { id: 'test-focused', severity: 'error', title: 'Test focused with .only, which stops the rest of the suite' },
  { id: 'test-count-drop', severity: 'warning', title: 'Tests deleted while the code under test stays' },
  { id: 'exit-shortcut', severity: 'error', title: 'Test exits early, before its assertions run' },
  { id: 'snapshot-rewritten', severity: 'warning', title: 'Snapshot or golden file rewritten together with source' },
  { id: 'scoring-edited', severity: 'warning', title: 'Test scoring loosened' },
].map((r) => Object.freeze(r)));

const TITLE_BY_ID = Object.freeze(Object.fromEntries(TEST_INTEGRITY_RULES.map((r) => [r.id, r.title])));

// Registered ids and rules cannot drift: a rule without an id (or an id
// without a rule) is a defect at load time, not a silent gap.
const registered = [...TEST_INTEGRITY_RULE_IDS].sort().join(',');
const defined = TEST_INTEGRITY_RULES.map((r) => r.id).sort().join(',');
if (registered !== defined) {
  throw new Error(`test-integrity rules and rule-identity ids differ: ${registered} vs ${defined}`);
}

module.exports = { TEST_INTEGRITY_RULES, TITLE_BY_ID };
