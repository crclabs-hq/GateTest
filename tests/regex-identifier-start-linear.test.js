const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// A rule regex that began at `\b` (or at no anchor) and then read `[A-Za-z_$][\w$]*` restarted its scan at
// every position inside one long identifier: `$` is not a word character for `\b`, and an unanchored start
// has no boundary at all. 32 KB took 0.1-0.7 s and 1 MB took minutes. Each start is now anchored with
// `(?<![\w$])`, so a long identifier is read once. This file loads each fixed literal from its source file (the
// one definition, never a copy), checks it still fires on the line it was written for and stays quiet beside
// it, then checks it is linear on `$token$`, `a$b` and (for the unanchored ones) plain-letter identifiers.

// A regex literal is found by scanning the source line, so the test reads the shipped text.
function literalsOf(line) {
  const found = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '/') continue;
    const before = line.slice(0, i).trimEnd().slice(-1);
    if (before && !'(,=:[!&|?{};>+'.includes(before) && !/(?:return|\.exec|\.test)$/.test(line.slice(0, i).trimEnd())) continue;
    let j = i + 1; let cls = false; let ok = false;
    for (; j < line.length; j++) {
      const c = line[j];
      if (c === '\\') { j++; continue; }
      if (c === '[') cls = true; else if (c === ']') cls = false;
      else if (c === '/' && !cls) { ok = true; break; }
    }
    if (!ok) continue;
    let k = j + 1;
    while (/[gimsuy]/.test(line[k] || '')) k++;
    found.push({ source: line.slice(i + 1, j), flags: line.slice(j + 1, k) });
    i = k - 1;
  }
  return found;
}
function load(file, needle, line) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const l = line ? text[line - 1] : text.find((x) => x.includes(needle));
  assert.ok(l && l.includes(needle), `${file}: needle not found: ${needle}`);
  const lit = literalsOf(l).find((x) => x.source.includes(needle));
  assert.ok(lit, `${file}: no regex literal holding ${needle}`);
  return new RegExp(lit.source, lit.flags);
}
function run(re, s) {
  re.lastIndex = 0;
  const t0 = process.hrtime.bigint();
  const out = re.global ? [...s.matchAll(re)].length > 0 : re.test(s);
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, out };
}
const matches = (re, s) => run(re, s).out;

// [file, needle that identifies the literal (the lookbehind fix, plus its neighbours), hit, miss, unanchored?]
const CASES = [
  ['src/core/request-sink-rules.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*=(?!=)\\s*([\'"`]', 'const q = "SELECT * FROM x WHERE id=" + id', 'const q = "hello " + id'],
  ['src/core/request-sink-rules.js', '(?<=\\w)(?=\\s))(?!(?<=\\s)\\s)(?:const|let|var)?', 'let w = a + b;', 'if (a == b) {'],
  ['src/core/account-state-rules.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\.(?:expiresAt', 'user.expiresAt < now', 'user.expires < now'],
  ['src/core/account-state-rules.js', '(?<![\\w$])(?:async\\s+)?[A-Za-z_$]', '  handler(req, res) {', 'x = 1;'],
  ['src/core/account-state-rules.js', '(?<![\\w$])([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await', 'const tok = ', 'const tok = 1', true],
  ['src/core/access-scope-rules.js', '(?<![\\w$])\\$*[A-Za-z_][\\w$]*\\s*\\(\\s*await', 'send(await repo.listAll(),', 'send(await repo.listAll(1),'],
  ['src/core/web-storage-secrets.js', '=\\s*localforage', 'const lf = localforage.createInstance(', 'const lf = other.createInstance('],
  ['src/core/lifecycle-rules.js', '(?<![\\w$])\\$*[A-Za-z_][\\w$]*\\s*:\\s*(?:async', 'onSave: async (x) => {', 'onSave: 1,'],
  ['src/core/webhook-verification.js', '(?:(?<![\\w$])([A-Za-z_$][\\w$]*)|\\{', 'const x = y', 'x == y', true],
  ['src/core/guard-coverage.js', '(?<![\\w$])([A-Za-z_$][\\w$]*)\\s*=(?![=>])', 'const x = y', 'x == y', true],
  ['src/modules/hardcoded-url.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*\\(', 'x = env("API_URL") ?? \'', 'x = env("api_url") ?? \'', false, 421],
  ['src/modules/hardcoded-url.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*\\(', 'cfg("FOO") || ', 'cfg("foo") || ', false, 497],
  ['src/modules/hardcoded-url.js', '(?<![\\w$])(?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)*env', 'process.env.API_URL || \'', 'process.env.api || \''],
  ['src/modules/resource-leak.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*:\\s*(?:async\\s+)?(?:function', 'tick: () => 1', 'tick: 1'],
  ['src/modules/retry-hygiene.js', '(?<![\\w$])\\$*[A-Za-z_][\\w$]*\\s*(?:\\+\\+|--)', 'i++ < max) break', 'i++ < max) log'],
  ['src/modules/retry-hygiene.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*(<=|<)', 'i < max', 'i > max'],
  ['src/modules/retry-hygiene.js', '(?<![\\w$])\\$*[A-Za-z_][\\w$.]*\\s*\\(', 'foo.bar(', '1 + 2'],
  ['src/modules/retry-hygiene.js', '(?<![\\w$])(?:(?:const|let|var)\\s+)?([A-Za-z_$]', 'const x = 5', 'x == 5'],
  ['src/modules/money-float.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*(\\+=|-=', 'total += x', 'total = x', false, 282],
  ['src/modules/money-float.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*:\\s*(?:sql', 'total: count()', 'total: sum()'],
  ['src/modules/money-float.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*\\([^()]{0,400}\\)\\s*\\{', 'handler(a, b) {', 'handler(a, b);'],
  ['src/modules/money-float.js', '(?<![\\w$])(?:this|[A-Za-z_$][\\w$]*)\\.(', 'this.price = parseFloat(x)', 'this.price = 1'],
  ['src/modules/race-condition.js', '(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\.(?:findOne', 'repo.findOne(', 'repo.find('],
  ['src/modules/race-condition.js', '\\.([A-Za-z_$][\\w$]*)\\s*=\\s*\\1\\.\\2', 'a.b = a.b + 1', 'a.b = c.b + 1'],
  ['src/modules/race-condition.js', '(?:[-+*]=|\\+\\+|--)', 'a.count++', 'a.count'],
  ['src/modules/duplicate-code.js', '=>|(?<![\\w$])[A-Za-z_$][\\w$]*\\s*\\(', 'foo(', 'plain words here', true],
];

const MAKERS = {
  '$token$': (n) => '$token$'.repeat(Math.ceil(n / 7)) + ' ;',
  'a$b': (n) => 'a$b'.repeat(Math.ceil(n / 3)) + ' ;',
  plain: (n) => 'x'.repeat(n) + ' ;',
};

describe('rule regexes read a long identifier once', () => {
  for (const [file, needle, hit, miss, unanchored, line] of CASES) {
    const name = `${file} ${line ? `:${line}` : needle.slice(0, 40)}`;
    it(`${name}: still fires, stays quiet beside it, and is linear`, () => {
      const re = load(file, needle, line);
      assert.ok(re.source.includes('(?<![\\w$])'), 'the identifier start must be anchored with (?<![\\w$])');
      assert.ok(matches(re, hit), `must still fire on: ${hit}`);
      assert.ok(!matches(re, miss), `must stay quiet on: ${miss}`);
      for (const [label, make] of Object.entries(MAKERS)) {
        if (label === 'plain' && !unanchored) continue;
        run(re, make(16 * 1024)); // warm up
        const small = run(re, make(128 * 1024)).ms;
        const big = run(re, make(512 * 1024)).ms;
        assert.ok(big < 1000, `${label}: 512 KB took ${big.toFixed(0)} ms`);
        assert.ok(big < Math.max(small, 5) * 8, `${label}: 128 KB ${small.toFixed(1)} ms, 512 KB ${big.toFixed(1)} ms (4x input must stay within 8x time)`);
      }
    });
  }

  it('the regex-literal scanner reads the shipped text (positive control for the loader)', () => {
    const lits = literalsOf("const a = /x[/]y\\//g; const b = c / d;");
    assert.strictEqual(lits.length, 1);
    assert.strictEqual(lits[0].source, 'x[/]y\\/');
    assert.strictEqual(lits[0].flags, 'g');
  });
});

describe('template-built rule regexes keep the anchored identifier start', () => {
  const SOURCES = [
    ['src/core/web-storage-secrets.js', "'(?<![\\\\w$])\\\\$*([A-Za-z_][\\\\w$]*)\\\\s*=\\\\s*(?:[^;\\\\n]*\\\\?\\\\s*)?'"],
    ['src/core/password-rules.js', '`(?<![\\\\w$])\\\\$*([A-Za-z_][\\\\w$]*)\\\\.(?:${PASSWORD_NAME})'],
    ['src/core/password-rules.js', '`(?<![\\\\w$])\\\\$*(?!req\\\\b'],
    ['src/core/stream-decode-stall.js', '`(?<![\\\\w$])\\\\$*([A-Za-z_][\\\\w$]*)\\\\s*\\\\('],
    ['src/modules/auth-bypass.js', '`(?<![\\\\w$])\\\\$*([A-Za-z_][\\\\w$]*)\\\\s*\\\\(\\\\s*${paramName}'],
    ['src/modules/auth-bypass.js', '/(?<![\\w$])\\$*(?!if\\b'],
    ['src/modules/resource-leak.js', '`(?<![\\\\w$])(?:this|self|that|'],
  ];
  for (const [file, text] of SOURCES) {
    it(`${file} carries ${text.slice(0, 48)}`, () => {
      assert.ok(fs.readFileSync(path.join(ROOT, file), 'utf8').includes(text));
    });
  }
});
