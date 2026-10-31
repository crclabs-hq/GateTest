#!/usr/bin/env node
/**
 * Quick-gate mutation coverage (build-plan GT-F.26).
 *
 * Question: of N planted LOGIC bugs (behaviour is wrong, syntax is fine),
 * how many does the quick suite flag? Each bug is applied to a temp copy of
 * a small clean fixture, the quick suite runs on it, and the bug counts as
 * caught only when the mutant produces a finding the clean fixture does not
 * (compared by module + rule + file + message; a line shift is not a catch). The clean fixture is
 * scanned twice first; if those two disagree the measurement refuses to
 * record anything (Doctrine #1: no success from an unstable baseline).
 *
 * Output: reliability-corpus/quick-gate-mutation.json (generated; the test
 * tests/quick-gate-mutation.test.js pins it and lets `caught` only rise).
 *
 * Usage: node scripts/quick-gate-mutation.js [--write] [--out <file>]
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const GATETEST = path.join(ROOT, 'bin', 'gatetest.js');
const OUT = path.join(ROOT, 'reliability-corpus', 'quick-gate-mutation.json');

const FIXTURE = {
  'package.json': '{"name":"qgm-fixture","version":"1.0.0","main":"index.js"}\n',
  '.gitignore': 'node_modules\n.env\n.gatetest\n',
  'index.js': [
    "'use strict';",
    "const lib = require('./lib');",
    'module.exports = lib;',
    '',
  ].join('\n'),
  'lib.js': [
    "'use strict';",
    'function total(items) {',
    '  let sum = 0;',
    '  for (let i = 0; i < items.length; i++) {',
    '    sum += items[i].price * items[i].qty;',
    '  }',
    '  return sum;',
    '}',
    'function isAdult(age) {',
    '  return age >= 18;',
    '}',
    'function clamp(n, lo, hi) {',
    '  if (n < lo) return lo;',
    '  if (n > hi) return hi;',
    '  return n;',
    '}',
    'function firstN(list, n) {',
    '  return list.slice(0, n);',
    '}',
    'function canEdit(user, doc) {',
    '  return user.id === doc.ownerId || user.role === "admin";',
    '}',
    'function discount(price, pct) {',
    '  return price - price * (pct / 100);',
    '}',
    'function average(nums) {',
    '  if (nums.length === 0) return 0;',
    '  return nums.reduce((a, b) => a + b, 0) / nums.length;',
    '}',
    'function isEmpty(list) {',
    '  return list.length === 0;',
    '}',
    'async function retry(fn, times) {',
    '  let lastError = null;',
    '  for (let attempt = 0; attempt < times; attempt++) {',
    '    try {',
    '      return await fn(attempt);',
    '    } catch (err) {',
    '      lastError = err;',
    '    }',
    '  }',
    '  throw lastError;',
    '}',
    'module.exports = { total, isAdult, clamp, firstN, canEdit, discount, average, isEmpty, retry };',
    '',
  ].join('\n'),
};

/** Each planted bug: one exact substring of lib.js replaced by a wrong one. */
const BUGS = [
  { id: 'relational-boundary', file: 'lib.js', from: 'age >= 18', to: 'age > 18' },
  { id: 'relational-flip', file: 'lib.js', from: 'if (n < lo) return lo;', to: 'if (n > lo) return lo;' },
  { id: 'arithmetic-swap', file: 'lib.js', from: 'sum += items[i].price * items[i].qty;', to: 'sum += items[i].price + items[i].qty;' },
  { id: 'off-by-one-loop', file: 'lib.js', from: 'i < items.length', to: 'i <= items.length' },
  { id: 'off-by-one-slice', file: 'lib.js', from: 'list.slice(0, n)', to: 'list.slice(0, n + 1)' },
  { id: 'logical-and-or', file: 'lib.js', from: 'user.id === doc.ownerId || user.role', to: 'user.id === doc.ownerId && user.role' },
  { id: 'wrong-sign', file: 'lib.js', from: 'return price - price * (pct / 100);', to: 'return price + price * (pct / 100);' },
  { id: 'wrong-divisor', file: 'lib.js', from: '/ nums.length;', to: '/ (nums.length + 1);' },
  { id: 'inverted-guard', file: 'lib.js', from: 'nums.length === 0) return 0', to: 'nums.length !== 0) return 0' },
  { id: 'wrong-initial', file: 'lib.js', from: 'let sum = 0;', to: 'let sum = 1;' },
  { id: 'removed-guard', file: 'lib.js', from: '  if (n > hi) return hi;\n', to: '' },
  { id: 'constant-return', file: 'lib.js', from: 'return list.length === 0;', to: 'return false;' },
  { id: 'negated-return', file: 'lib.js', from: 'return age >= 18;', to: 'return !(age >= 18);' },
  { id: 'dropped-await', file: 'lib.js', from: 'return await fn(attempt);', to: 'return fn(attempt);' },
  { id: 'swallowed-error', file: 'lib.js', from: 'throw lastError;', to: 'return null;' },
  { id: 'wrong-loop-start', file: 'lib.js', from: 'let attempt = 0; attempt < times', to: 'let attempt = 1; attempt < times' },
  { id: 'strict-to-loose', file: 'lib.js', from: 'user.id === doc.ownerId', to: 'user.id == doc.ownerId' },
  { id: 'wrong-variable', file: 'lib.js', from: 'if (n > hi) return hi;', to: 'if (n > hi) return lo;' },
];

function writeTree(dir, files) {
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
}

/** Quick suite on a directory; returns the sorted finding keys. */
function scan(dir) {
  const r = spawnSync(process.execPath, [GATETEST, '--suite', 'quick', '--project', dir, '--json'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_ADMIN: '' },
  });
  const line = String(r.stdout || '').split('\n').filter((l) => l.startsWith('{')).pop();
  if (!line) throw new Error(`quick suite produced no JSON report (status ${r.status}): ${String(r.stderr).slice(-300)}`);
  const report = JSON.parse(line);
  return (report.issues || [])
    .map((i) => [i.module, i.ruleId, i.file, i.message].join('|')).sort();
}

function measure() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qgm-'));
  try {
    writeTree(dir, FIXTURE);
    const baseline = scan(dir);
    const again = scan(dir);
    if (JSON.stringify(baseline) !== JSON.stringify(again)) {
      throw new Error('baseline is not stable across two runs: refusing to record a measurement');
    }
    const known = new Set(baseline);
    const bugs = BUGS.map((bug) => {
      const src = FIXTURE[bug.file];
      if (src.split(bug.from).length !== 2) throw new Error(`bug ${bug.id}: "from" must occur exactly once`);
      writeTree(dir, { ...FIXTURE, [bug.file]: src.replace(bug.from, () => bug.to) });
      const added = scan(dir).filter((k) => !known.has(k));
      return { id: bug.id, caught: added.length > 0, by: [...new Set(added.map((k) => k.split('|').slice(0, 2).join(':')))] };
    });
    return { baselineFindings: baseline.length, bugs };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Identity of the fixture and the bug list: a change forces a re-measure. */
function inputsSha() {
  return crypto.createHash('sha256').update(JSON.stringify([FIXTURE, BUGS])).digest('hex').slice(0, 16);
}

function previousFloor(out) {
  try { return Number(JSON.parse(fs.readFileSync(out, 'utf8')).floor) || 0; } catch { return 0; }
}

function run(argv) {
  const m = measure();
  const caught = m.bugs.filter((b) => b.caught).length;
  const out = argv.includes('--out') ? path.resolve(argv[argv.indexOf('--out') + 1]) : OUT;
  const doc = {
    schema: 1,
    generatedBy: 'scripts/quick-gate-mutation.js',
    date: new Date().toISOString().slice(0, 10),
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    suite: 'quick',
    planted: m.bugs.length,
    caught,
    floor: Math.max(previousFloor(out), caught),
    inputsSha: inputsSha(),
    baselineFindings: m.baselineFindings,
    notCovered: m.bugs.filter((b) => !b.caught).map((b) => b.id),
    bugs: m.bugs,
    note: 'Logic bugs (valid syntax, wrong behaviour) planted one at a time in a clean fixture. A bug is caught when the quick suite reports a finding the clean fixture does not. Behaviour bugs need tests that run; those are covered by the mutation module (full/nuclear suites, GitHub Action), which is not part of the quick suite.',
  };
  if (argv.includes('--write') || argv.includes('--out')) fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
  process.stdout.write(`quick-gate mutation: ${caught} of ${doc.planted} planted logic bugs caught\n`);
  return doc;
}

if (require.main === module) run(process.argv.slice(2));
module.exports = { BUGS, FIXTURE, measure, scan, writeTree, inputsSha, OUT };
