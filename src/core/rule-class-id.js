'use strict';
/**
 * The CLASS of a rule id: what telemetry uploads and /noise publishes.
 *
 * `ruleIdentity` (rule-identity.js) strips the file and line, but some rules
 * embed more of the scanned tree in their id: `dependencies:wildcard:bundler:solid_queue`
 * carries a dependency name. That is customer data. The class id keeps only
 * the rule vocabulary: `dependencies:wildcard:bundler`.
 *
 * Fail closed, at every position:
 *   - the root must be a module's id prefix (the table's `m` roots, generated
 *     from the id literals in src/modules by scripts/generate-rule-class-table.js);
 *     an unknown root drops the whole id (null);
 *   - every later segment must be a literal the table knows under the same
 *     prefix, or a value at an ENUM_HEADS position (a fixed table in our code);
 *   - anything else, and everything after it, is dropped.
 * There is no fallback for a token the table does not know: an id built by
 * concatenation (`dependencies:acme-secret-pkg`) loses the unknown segment.
 * The local report and `.gatetestignore` keep the full id; only the upload is narrowed.
 *
 * One definition: the engine (scan-telemetry.js) and the website
 * (scan-telemetry-sanitize.js, the migration generator) both import this.
 */

const TABLE = require('./rule-class-table.json');

const MAX_RULE_LEN = 120;
const ROOT_RE = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
// A value from one of our own rule tables (a rule code, a viewport name).
const ENUM_RE = /^[A-Za-z][A-Za-z0-9-]{0,47}$/;

const VOCAB = new Map();
/** The tokens our own source spells for this root: the only values an enum slot accepts. */
function vocabOf(root, node) {
  let v = VOCAB.get(root);
  if (!v) { v = new Set(node.v || []); VOCAB.set(root, v); }
  return v;
}

/**
 * @param {string} id  a rule identity, as ruleIdentity returns it
 * @returns {string|null}  the class id, or null when the root is not a module's id prefix
 */
function classRuleId(id) {
  if (typeof id !== 'string' || !id || id.length > MAX_RULE_LEN) return null;
  if (/[\s/\\]/.test(id)) return null;
  const segs = id.split(':');
  if (!ROOT_RE.test(segs[0])) return null;
  const kept = [segs[0]];
  let node = Object.prototype.hasOwnProperty.call(TABLE.c, segs[0]) ? TABLE.c[segs[0]] : null;
  if (!node || !node.m) return null;
  const vocab = vocabOf(segs[0], node);
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    const literal = node.c && Object.prototype.hasOwnProperty.call(node.c, seg) ? node.c[seg] : null;
    if (literal) { kept.push(seg); node = literal; continue; }
    if (node.w && ENUM_RE.test(seg) && vocab.has(seg)) { kept.push(seg); node = node.w; continue; }
    break;
  }
  return kept.join(':');
}

/** True when `id` is already a class id (what the server accepts). */
function isClassRuleId(id) {
  return typeof id === 'string' && classRuleId(id) === id;
}

module.exports = { classRuleId, isClassRuleId, MAX_RULE_LEN };
