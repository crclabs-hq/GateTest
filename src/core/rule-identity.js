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
 * The CLASS of a rule id: what telemetry sends and /noise publishes. An identity can embed
 * the scanned repository (`dependencies:wildcard:bundler:solid_queue`); the class is its
 * longest prefix in rule-class-ids.json (scripts/generate-rule-class-ids.js reads that list
 * off our own source). Fails closed: no listed prefix is null, never sent raw. The local
 * report and `.gatetestignore` keep the full identity.
 *
 * A list that is missing or does not parse is `available: false` with nothing in it: nothing is
 * a class, so nothing is sent, and no scan fails over it.
 */
let _known = null;
function known() {
  if (_known) return _known;
  let list = {};
  try { list = require('./rule-class-ids.json'); } catch { /* not checked: available stays false */ } // error-ok
  const keys = ['ids', 'modules', 'suites', 'whole'];
  const available = Boolean(list) && keys.every((k) => Array.isArray(list[k]) && list[k].length > 0);
  _known = Object.fromEntries(keys.map((k) => [k, new Set(available ? list[k] : [])]));
  _known.groups = new Set([..._known.ids].flatMap((id) => {
    const segs = id.split(':');
    return segs.slice(1).map((_, i) => segs.slice(0, i + 1).join(':'));
  }));
  _known.available = available;
  return _known;
}

/** False when the class list could not be read: callers answer "not checked" and send nothing. */
const classListAvailable = () => known().available;
const CLASS_LIST_NOT_CHECKED = 'rule class list not checked';

/**
 * A listed id that stands for several rules, not one: a root (`secrets`, where unnamed `secrets:*`
 * ids pool) or a prefix of other listed ids, unless our source emits exactly that id. Its counts
 * are no rule's, so it is never demoted and never published. Without the list, any bare root.
 */
function isPooledClass(id) {
  if (typeof id !== 'string') return false;
  const { available, ids, whole, groups } = known();
  if (!available) return !id.includes(':');
  return ids.has(id) && !whole.has(id) && (!id.includes(':') || groups.has(id));
}

function classRuleId(id) {
  if (typeof id !== 'string') return null;
  const { ids } = known();
  let prefix = id;
  while (prefix && !ids.has(prefix)) prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf(':')));
  return prefix || null;
}

// Whole-value membership: a custom module or suite is named by the customer and is in no list.
const isClassRuleId = (id) => known().ids.has(id);
const isBuiltInModuleName = (name) => known().modules.has(name);
const isBuiltInSuiteName = (name) => known().suites.has(name);

const _nonNegInt = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0; };

/** `[{ id, fired, silenced, fixed?, dismissed? }]` with every id reduced to its class, counts summed. */
function classRuleCounts(rules) {
  const byId = new Map();
  for (const r of Array.isArray(rules) ? rules : []) {
    const id = r ? classRuleId(r.id) : null;
    if (!id) continue;
    const e = byId.get(id) || { id, fired: 0, silenced: 0 };
    e.fired += Math.max(0, Number(r.fired) || 0);
    e.silenced += Math.max(0, Number(r.silenced) || 0);
    const fixed = _nonNegInt(r.fixed);
    const dismissed = _nonNegInt(r.dismissed);
    if (fixed > 0) e.fixed = (e.fixed || 0) + fixed;
    if (dismissed > 0) e.dismissed = (e.dismissed || 0) + dismissed;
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

module.exports = {
  ruleIdentity, classRuleId, isClassRuleId, isPooledClass, isBuiltInModuleName, isBuiltInSuiteName, classRuleCounts,
  classListAvailable, CLASS_LIST_NOT_CHECKED, TEST_INTEGRITY_RULE_IDS, testIntegrityIdentity,
};
