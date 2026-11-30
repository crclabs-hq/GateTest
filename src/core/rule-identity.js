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
 * The CLASS of a rule id: what telemetry sends and /noise publishes. An
 * identity can embed the scanned repository
 * (`dependencies:wildcard:bundler:solid_queue`); the class is its longest
 * prefix in src/core/rule-class-ids.json, the list
 * scripts/generate-rule-class-ids.js reads off our own source. Fails closed:
 * an id with no listed prefix is null, never sent raw. The local report and
 * `.gatetestignore` keep the full identity. Engine and website import this.
 */
let _known = null;
function known() {
  if (!_known) {
    const list = require('./rule-class-ids.json');
    _known = { ids: new Set(list.ids), modules: new Set(list.modules), suites: new Set(list.suites) };
  }
  return _known;
}

function classRuleId(id) {
  if (typeof id !== 'string') return null;
  const { ids } = known();
  let prefix = id;
  while (prefix && !ids.has(prefix)) prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf(':')));
  return prefix || null;
}

// Whole-value membership. The server stores only a listed class id; a custom module or
// suite is named by the customer (its file, its `.gatetest.json`) and is in neither list.
const isClassRuleId = (id) => known().ids.has(id);
const isBuiltInModuleName = (name) => known().modules.has(name);
const isBuiltInSuiteName = (name) => known().suites.has(name);

/** `[{ id, fired, silenced }]` with every id reduced to its class, counts of the same class summed. */
function classRuleCounts(rules) {
  const byId = new Map();
  for (const r of Array.isArray(rules) ? rules : []) {
    const id = r ? classRuleId(r.id) : null;
    if (!id) continue;
    const e = byId.get(id) || { id, fired: 0, silenced: 0 };
    e.fired += Math.max(0, Number(r.fired) || 0);
    e.silenced += Math.max(0, Number(r.silenced) || 0);
    byId.set(id, e);
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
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

module.exports = { ruleIdentity, classRuleId, isClassRuleId, isBuiltInModuleName, isBuiltInSuiteName, classRuleCounts, TEST_INTEGRITY_RULE_IDS, testIntegrityIdentity };
