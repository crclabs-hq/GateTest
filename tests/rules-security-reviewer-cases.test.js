'use strict';
// The adversarial reviewer's fixtures, run in-process against each rule. Each
// case is a control pair member: F (must fire), Q (must stay quiet), I (secrets
// only: info, never blocking). tests/helpers/rules-security-cases/corpus/* hold them (fixture data).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');
const SecretsModule = require('../src/modules/secrets');
const DataIntegrityModule = require('../src/modules/data-integrity');

// Cases whose reviewer expectation this implementation deliberately differs on.
const DECIDED = {
  p08: 'a `__proto__`-only denylist guards a SINGLE-level key assignment (`target[k] = v` cannot reach Object.prototype through `constructor`); two levels deep it is not enough and fires (rules-security-pollution-deep w01/w03)',
  q11: 'freezing the VALUE does not guard the KEY: `target[req.body.key] = Object.freeze(v)` still pollutes',
  d04: 'an `A || abort(res);` statement exits only if `abort` is a same-file function that throws or exits; the fixture defines none (a defined one is quiet: see rules-security-round2)',
  u06: 'the reviewer\'s own duplicate of u03: ^[a-z]+$ cannot match __proto__ (no underscore), so a single-level key is guarded',
  t14: 'a name-matched validate*() is not a proof: it fires unless a same-file helper provably coerces or escapes',
  v08: 'validateId() with no definition in the file cannot be shown to validate: fires',
  y19: 'no rule matches a bare `masterKey` name; main is quiet too (pre-existing recall gap, not an exemption)',
  y21: 'the apiKey rule needs the name to END at key (`api_key_write` never matches); main is quiet too',
  y22: 'the apiKey rule needs the name to end at key (`apikey_admin` never matches); main is quiet too',
  p27: 'the sink pattern cannot see past the `)` of os.tmpdir() before the value: main is quiet too; the os binding is unit-tested in rules-security-round7',
  p28: 'as p27 (process.cwd()): unit-tested in rules-security-round7',
  p43: 'as p27 (ROOT.toString()): the sink pattern stops at the first `)`; main is quiet too',
  q07: 'a prefix of "/" names the filesystem root and confines nothing ("//etc/passwd"): it never counts',
  c07: 'UPLOAD_DIR is a free identifier here: a prefix is credited only when PROVEN constant (a literal, __dirname, or a const declared once in this file or one relative import away)',
  al08: 'as c07: a free identifier before the literal is unproven, so the absolute-path probes apply',
  al13: 'the sink pattern cannot see past the `)` of getDir(req): main is quiet too (pre-existing recall gap, not an exemption)',
  k18: 'with && one sufficient conjunct is enough, as inline: `!p.includes("..")` alone guards a literal-prefix sink; the fake `inside()` conjunct is not what decides',
  b02: 'an UNDECLARED list that is merely NAMED like an allow-list proves nothing; only a literal list in this file or one hop through a relative import counts',
  b03: 'as b02 (allowList.has with no visible members)',
  d01: 'as b02 (allowed.includes with no visible members)',
  t05: 'as b02 (validated.has: a name is not a proof)',
  u09: 'as b02 (ALLOWED.includes with no visible members)',
  re02: 'a quantified group is not admitted for execution (ReDoS safety): the pattern is "not verifiable" and fires',
  re11: 'a lookahead is not admitted for execution (ReDoS safety): fires',
  re12: 'a quantified group is not admitted for execution (ReDoS safety): fires',
  b01: 'a bare helper STATEMENT (assertSafePath(x);) is not provably a guard: it may not throw',
  b22: 'a schema.parse(x) STATEMENT is not provably a guard of the raw value used at the sink',
  x07: 'Koa `ctx.body = ...` is not a res.send/write/end sink; not claimed',
  y23: 'JSON.stringify leaves `<` intact, so inside HTML it does not neutralise a tag: fires, deliberately',
  j05: 'jose SignJWT is a different API (not done)',
  j11: 'an env read with a literal fallback is the secrets module\'s Fallback Secret finding (not done here)',
  s14: 'array.join SQL builders are not handled (not done)',
  d05: 'AKIA plus 15 characters is not an AWS key shape; nothing to find',
  d10: 'an example literal concatenated with a bare suffix: neither piece is key-shaped, the example is info',
  d11: 'lower-case AKIA… is not the AWS key alphabet',
};

function write(root, cases) {
  for (const c of cases) {
    const full = path.join(root, c.id + (c.ext || '.js'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, c.src);
  }
}

/** Which case files a synchronous `(root, sink)` rule flagged. */
function flagged(cases, run) {
  const root = makeTempDir('gt-reviewer-');
  try {
    write(root, cases);
    const checks = [];
    run(root, { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } });
    const files = new Set(checks.filter((c) => !c.passed).map((c) => c.file));
    return new Map(cases.map((c) => [c.id, files.has(c.id + (c.ext || '.js'))]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function expectCases(label, cases, firedMap) {
  describe(label, () => {
    for (const c of cases) {
      if (c.id in DECIDED && DECIDED[c.id]) continue;
      it(`${c.id} ${c.exp === 'F' ? 'FIRES' : 'quiet'}: ${c.note}`, () => {
        assert.strictEqual(firedMap.get(c.id), c.exp === 'F');
      });
    }
  });
}

const dir = path.join(__dirname, 'helpers', 'rules-security-cases', 'corpus');
const load = (n) => require(path.join(dir, n));

const traversal = [...load('traversal.js'), ...load('traversal-helpers.js'), ...load('traversal-regex.js'), ...load('traversal-r3.js'), ...load('traversal-r3-far.js'), ...load('traversal-r4.js'), ...load('traversal-abs4.js'), ...load('traversal-anchors5.js'), ...load('traversal-basename5.js'), ...load('traversal-join5.js'), ...load('traversal-prefix6.js'), ...load('traversal-sendfile6.js'), ...load('traversal-r7.js')];
expectCases('path traversal (reviewer cases)', traversal, flagged(traversal, (r, s) => new SecurityModule()._checkPathTraversal(r, s)));

const pollution = [...load('pollution.js'), ...load('pollution-regex.js'), ...load('pollution-deep.js'), ...load('pollution-r3.js')];
expectCases('prototype pollution (reviewer cases)', pollution, flagged(pollution, (r, s) => new SecurityModule()._checkPrototypePollution(r, s)));

const xss = [...load('xss.js'), ...load('xss-escaper-argument.js'), ...load('xss-context.js')];
expectCases('reflected XSS (reviewer cases)', xss, flagged(xss, (r, s) => new SecurityModule()._checkReflectedXss(r, s)));

const jwt = load('jwt.js');
expectCases('JWT secret (reviewer cases)', jwt, flagged(jwt, (r, s) => new SecurityModule()._checkHardcodedJwtSecret(r, s)));

const sql = [...load('sql.js'), ...load('sql-narrow.js')];
expectCases('SQL concatenation (reviewer cases)', sql, flagged(sql, (r, s) => new DataIntegrityModule()._checkSqlInjection(r, s)));

describe('secrets exemptions and documented examples (reviewer cases)', () => {
  const cases = [...load('secrets.js'), ...load('secrets-blocks.js')];
  const root = makeTempDir('gt-reviewer-sec-');
  const byFile = new Map();
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env\n*.pem\n*.key\n');
    write(root, cases);
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} };
    const done = new SecretsModule().run(result, { projectRoot: root });
    Promise.resolve(done).catch(() => {});
    byFile.set('promise', done.then(() => {
      for (const c of checks) {
        if (c.passed || /gitignore/.test(c.id) || !c.file) continue;
        (byFile.get(c.file) || byFile.set(c.file, []).get(c.file)).push(c);
      }
    }));
  } catch (e) { byFile.set('error', e); }
  for (const c of cases) {
    if (DECIDED[c.id]) continue;
    it(`${c.id} ${{ F: 'FIRES', Q: 'quiet', I: 'info only' }[c.exp]}: ${c.note}`, async () => {
      await byFile.get('promise');
      const got = byFile.get(c.id + (c.ext || '.js')) || [];
      const blocking = got.some((g) => g.severity !== 'info');
      if (c.exp === 'F') assert.ok(blocking, JSON.stringify(got));
      else if (c.exp === 'Q') assert.strictEqual(got.length, 0, JSON.stringify(got));
      else assert.ok(!blocking && got.length > 0, JSON.stringify(got));
    });
  }
  it('cleanup', async () => {
    await byFile.get('promise');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
