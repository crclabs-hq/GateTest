'use strict';
/**
 * Findings -> one short, specific sentence an agent can act on.
 *   "GateTest: not done — 2 stubs added (src/a.js:12, src/b.js:40),
 *    1 test skipped (tests/x.test.js:8). Fix these, then finish."
 * Pure: no git, no engine, no fs.
 */
const { plural } = require('./hook-io');

// The engine's fake-fix rule ids (src/modules/fake-fix-detector.js PATTERN_RULES,
// plus the test-integrity ids in src/core/rule-identity.js TEST_INTEGRITY_RULE_IDS),
// grouped by what the agent did. A grouped rule blocks at any severity; rules not
// listed here block only at error severity. tests/claude-code-plugin-lib.test.js
// asserts every id named here is one the engine can emit, so a renamed rule
// cannot silently stop blocking.
const GROUPS = [
  { key: 'stub', rules: ['return-true-stub'], one: 'stub added', many: 'stubs added' },
  { key: 'todo', rules: ['commented-out-code'], one: 'TODO added', many: 'TODOs added' },
  { key: 'skipped', rules: ['test-skip-added', 'test-xit-added', 'test-only-added', 'test-skipped', 'test-focused'], one: 'test skipped', many: 'tests skipped' },
  { key: 'removed', rules: ['test-block-deleted', 'test-count-drop'], one: 'test removed', many: 'tests removed' },
  { key: 'weakened', rules: ['assertion-removed', 'exit-shortcut', 'scoring-edited'], one: 'test weakened', many: 'tests weakened' },
];
const SKIP_RULES = GROUPS.find((g) => g.key === 'skipped').rules;
const SHOWN = 3;
const MAX_REASON = 900;

const where = (f) => `${f.file}${f.line ? `:${f.line}` : ''}`;
function locations(items) {
  const shown = items.slice(0, SHOWN).map(where).join(', ');
  return items.length > SHOWN ? `${shown}, +${items.length - SHOWN} more` : shown;
}
const part = (n, one, many, items) => `${plural(n, one, many)} (${locations(items)})`;

/** Dedupe by file:line:kind so the same line reported twice counts once. */
function unique(items, kind) {
  const seen = new Set();
  return items.filter((i) => {
    const k = `${kind}|${i.file}|${i.line}|${i.ruleId}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * @param {{ patterns: Array, suiteBlocking: Array }} found
 *   patterns: the engine's fake-fix findings { ruleId, file, line, severity }
 *   suiteBlocking: the quick suite's blocking issues { module, ruleId, file, line }
 * @returns {{ block: boolean, reason: string|null, counts: object }}
 */
function buildVerdict({ patterns = [], suiteBlocking = [] }) {
  const parts = [];
  const counts = {};
  const grouped = new Set();
  // `test(...)` -> `test.skip(...)` is one edit the engine reports twice (a
  // skip added, a test case removed, same file and line): count it once.
  const skippedAt = new Set(patterns.filter((p) => SKIP_RULES.includes(p.ruleId)).map((p) => `${p.file}:${p.line}`));
  for (const g of GROUPS) {
    const items = unique(patterns.filter((p) => g.rules.includes(p.ruleId)
      && !(g.key === 'removed' && skippedAt.has(`${p.file}:${p.line}`))), g.key);
    items.forEach((i) => grouped.add(i));
    counts[g.key] = items.length;
    if (items.length) parts.push(part(items.length, g.one, g.many, items));
  }
  const secrets = unique(suiteBlocking.filter((b) => b.module === 'secrets'), 'secret');
  counts.secret = secrets.length;
  if (secrets.length) parts.push(part(secrets.length, 'secret in the diff', 'secrets in the diff', secrets));

  const patches = unique(patterns.filter((p) => !grouped.has(p) && p.severity === 'error'), 'patch');
  counts.patch = patches.length;
  if (patches.length) parts.push(part(patches.length, 'symptom patch', 'symptom patches', patches));

  const other = unique(suiteBlocking.filter((b) => b.module !== 'secrets'), 'blocking');
  counts.blocking = other.length;
  if (other.length) parts.push(part(other.length, 'blocking finding', 'blocking findings', other));

  if (!parts.length) return { block: false, reason: null, counts };
  const reason = `GateTest: not done — ${parts.join(', ')}. Fix these, then finish.`;
  return { block: true, reason: reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1)}…` : reason, counts };
}

module.exports = { buildVerdict, GROUPS };
