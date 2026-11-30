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
 * an id with no listed prefix is null (never sent raw), and no character the
 * list does not spell can come back. The local report and `.gatetestignore`
 * keep the full identity. The engine and the website import this one function.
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
  let end = id.length;
  while (end > 0) {
    const prefix = id.slice(0, end);
    if (ids.has(prefix)) return prefix;
    end = prefix.lastIndexOf(':');
  }
  return null;
}

/** True when `id` is a known class id, whole: the only id the server stores. */
function isClassRuleId(id) {
  return typeof id === 'string' && known().ids.has(id);
}

/** A built-in module's name. A custom module is named after the customer's own file. */
function isBuiltInModuleName(name) {
  return typeof name === 'string' && known().modules.has(name);
}

/** One of our suite names. A suite in `.gatetest.json` is named by the customer. */
function isBuiltInSuiteName(name) {
  return typeof name === 'string' && known().suites.has(name);
}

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
