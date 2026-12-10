const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { SHAPES, BIG, SMALL, DRIVERS, defineGrowthTests, assertNotSuperlinear } = require('./helpers/long-line-linear');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');
const PerformanceModule = require('../src/modules/performance');
const { execIdentBefore, leftmostMatches } = require('../src/core/ident-before');
const { execSelfAssign, execUpdateInPlace } = require('../src/core/dotted-chain');
const { findPasswordDefects } = require('../src/core/password-rules');

// The 900 KB single-line linearity tests are split by module across three files (tests/helpers/long-line-linear.js holds the table):
// this one runs the five light modules, module-long-line-linear-security / -passwords run the two that take ~9 s each.
defineGrowthTests(describe, it, 'engine modules read a 900 KB single-line file in linear time', ['webhookPayload', 'moneyFloat', 'raceCondition', 'retryHygiene', 'performance']);

describe('the shipped csrf-disabled regex is linear on every shape', () => {
  const line = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'security.js'), 'utf8').split('\n').find((l) => l.includes("regex: /\\bdisable\\s*\\(\\s*['\"]csrf"));
  assert.ok(line, 'csrf rule line not found');
  const body = line.trim().slice('regex: /'.length, line.trim().lastIndexOf('/gi,'));
  const count = (text) => [...text.matchAll(new RegExp(body, 'gi'))].length;
  for (const shape of Object.keys(SHAPES)) {
    it(`csrf rule: ${shape}`, async () => {
      assert.strictEqual(count(SHAPES[shape](BIG)), 0);
      const m = await assertNotSuperlinear(assert, `csrf rule: ${shape}`, (size) => { const text = SHAPES[shape](size); return () => count(text); }, { sizes: [SMALL, BIG], maxEscalation: 1 });
      assert.ok(m.tLarge < HANG_GUARD_MS, `took ${m.tLarge.toFixed(0)} ms of CPU (hang guard)`);
      assert.ok(m.ratio < 8, `${m.tSmall.toFixed(0)} ms -> ${m.tLarge.toFixed(0)} ms of CPU`);
    });
  }
  it('a word of repeated csrf is linear too', async () => {
    const w = 'csrf'.repeat(BIG / 4);
    const grew1 = await assertGrowsLinearly(assert, 'a word of repeated csrf', (size) => { const text = 'csrf'.repeat(size / 4); return () => count(text); }, { sizes: [SMALL, BIG], maxEscalation: 1 });
    assert.ok(grew1.tLarge < HANG_GUARD_MS, `growth run ended in ${grew1.tLarge.toFixed(0)} ms of CPU (hang guard)`);
    assert.strictEqual(count(`${w} = false`), 1);
  });
});

describe('the anchored regexes still fire on their real line and stay quiet beside it', () => {
  const names = (r) => r.checks.filter((c) => !c.passed).map((c) => c.name);

  it('webhook-payload: a registered `.use(verifyWebhookSignature)` is honoured; `.use(express.json())` is no verification', async () => {
    const handler = "app.post('/webhook', (req, res) => {\n  const type = req.body.type;\n  res.sendStatus(200);\n});\n";
    const errors = async (head) => (await DRIVERS.webhookPayload({ 'src/a.js': head + handler })).checks.filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('webhook-payload:unvalidated:')).length;
    assert.strictEqual(await errors(''), 1, 'the unguarded handler is an error');
    assert.strictEqual(await errors('router.use(verifyWebhookSignature);\n'), 0, 'a registered signature middleware downgrades it');
    assert.strictEqual(await errors('$router.use(verifyWebhookSignature);\n'), 0, 'a `$` receiver counts as the same');
    assert.strictEqual(await errors('router.use(express.json());\n'), 1, 'a `.use(` that is no signature middleware does not');
    assert.strictEqual(await errors('foo().use(verifyWebhookSignature);\n'), 1, 'a call result is no receiver');
  });

  it('money-float: `.toFixed(1)` on a money name fires; `.toFixed(2)` and a non-money name stay quiet', async () => {
    const run = (line) => DRIVERS.moneyFloat({ 'src/a.js': `${line}\n` }).then(names);
    assert.ok((await run('const label = price.toFixed(1);')).length > 0);
    assert.ok((await run('const label = $price.toFixed(0);')).length > 0, '`$` receiver');
    assert.deepStrictEqual(await run('const label = price.toFixed(2);'), []);
    assert.deepStrictEqual(await run('const label = ratio.toFixed(1);'), []);
  });

  it('security: `csrf = false` fires; `csrfPrevention === false` and a token read stay quiet', async () => {
    const run = (line) => DRIVERS.security({ 'src/a.js': `${line}\n` }).then((r) => r.checks.filter((c) => !c.passed && /csrf/i.test(`${c.name} ${c.message || ''}`)).length);
    assert.ok(await run('const cfg = { csrfProtection: false };') > 0, 'key set to false');
    assert.ok(await run('enableCsrf(false);') > 0, 'call with false');
    assert.strictEqual(await run('if (config.csrfPrevention === false) { pick(); }'), 0);
    assert.strictEqual(await run('const t = req.csrfToken();'), 0);
  });

  it('security: a loopback-less `Bun.serve({` is a wildcard bind; a `hostname` beside it is quiet', async () => {
    const run = async (src) => (await DRIVERS.security({ 'src/a.js': src })).checks.filter((c) => !c.passed && c.name.startsWith('security:wildcard-bind:')).length;
    assert.strictEqual(await run("Bun.serve({ port: 3000, fetch(req) { return new Response('x'); } });\n"), 1);
    assert.strictEqual(await run("Bun.serve({ port: 3000, hostname: '127.0.0.1', fetch(req) { return new Response('x'); } });\n"), 0);
  });

  it('execIdentBefore reads `\\b([\\w$]+)<tail>` as the regex did (including non-zero from, `$` runs, and whitespace)', () => {
    const tail = /\s*\.\s*listen\s*\(/;
    const old = /\b([\w$]+)\s*\.\s*listen\s*\(/;
    for (const line of ['app.listen(3000)', '$app.listen(3000)', 'a$b . listen (1)', 'x.y.listen(1)', 'listen(3000)', 'foo().listen(1)', '$.listen(1)', '$$.listen(1)', '$$ app.listen(1)', 'é1.listen(1)']) {
      const a = old.exec(line); const b = execIdentBefore(line, tail);
      assert.deepStrictEqual(b && [b.index, b[0], b[1]], a && [a.index, a[0], a[1]], line);
    }
    const eqTail = /\s*=\s*1/;
    const eqOld = /\b([\w$]+)\s*=\s*1/g;
    for (const [line, from] of [['foo = 1', 1], ['foo$ = 1', 3], ['$$ a = 1', 0], ['a = b = 1', 0], ['a = 1; b = 1', 2]]) {
      eqOld.lastIndex = from;
      const a = eqOld.exec(line); const b = execIdentBefore(line, eqTail, from);
      assert.deepStrictEqual(b && [b.index, b[0], b[1]], a && [a.index, a[0], a[1]], `${line} @ ${from}`);
    }
    const ci = execIdentBefore('foo = BAR', /\s*=\s*bar/i);
    assert.deepStrictEqual(ci && [ci.index, ci[0], ci[1]], [0, 'foo = BAR', 'foo'], 'preserves non-g/y flags');
    assert.strictEqual(execIdentBefore('foo = BAR', /\s*=\s*bar/), null);
  });

  it('execIdentBefore rejects non-RegExp tails fail-closed', () => {
    for (const bad of ['raw-string', '', null, undefined, { source: '\\s*=\\s*1', flags: '' }]) {
      assert.throws(() => execIdentBefore('foo = 1', bad), { name: 'TypeError', message: /tail must be a RegExp/ });
      assert.throws(() => execIdentBefore('', bad), { name: 'TypeError', message: /tail must be a RegExp/ });
    }
  });

  it('performance: a leaky listener counts; `{ signal }` and a bounded registration stay quiet', () => {
    const count = (src) => new PerformanceModule()._leakyListenerCount(src);
    assert.strictEqual(count('function mount(c) {\n  window.addEventListener("keydown", onKey);\n  $el.a.addEventListener("click", f);\n}\n'), 2);
    assert.strictEqual(count('function mount(c) {\n  window.addEventListener("keydown", onKey, { signal: c.signal });\n}\n'), 0);
    assert.strictEqual(count('window.addEventListener("load", boot);\n'), 0);
  });
});

describe('the dotted-chain and identifier-run readers fire on the real line and stay quiet beside it', () => {
  const names = (r) => r.checks.filter((c) => !c.passed).map((c) => c.name);
  const OLD_SELF = /(?<![\w$])\$*([A-Za-z_][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.([A-Za-z_$][\w$]*)\s*=\s*\1\.\2\s*[-+*]/;
  const OLD_UPDATE = /(?<![\w$])\$*([A-Za-z_][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.[A-Za-z_$][\w$]*\s*(?:[-+*]=|\+\+|--)/;
  const same = (re, fn, line) => {
    const a = re.exec(line); const b = fn(line);
    assert.deepStrictEqual(b && [b.index, ...b], a && [a.index, ...a], line);
  };

  it('race-condition: `a.b.n = a.b.n + 1` and `a.b.n++` fire, including from an inner start; another object or a plain read is quiet', async () => {
    const run = (src) => DRIVERS.raceCondition({ 'src/a.js': src }).then(names);
    assert.strictEqual((await run('row.count = row.count + 1;\nawait row.save();\n')).length, 1);
    assert.strictEqual((await run('$row.count++;\nrow.save();\n')).length, 1, '`$` receiver');
    assert.strictEqual((await run('a.b.c = b.c + 1;\nb.save();\n')).length, 1, 'fires from the inner start `b`');
    assert.strictEqual((await run('row.count++;\nrow.save();\n')).length, 1, 'in-place update');
    assert.deepStrictEqual(await run('row.count = other.count + 1;\nrow.save();\n'), [], 'a different object is no lost update');
    assert.deepStrictEqual(await run('row.count = row.count;\nrow.save();\n'), [], 'no arithmetic');
    assert.deepStrictEqual(await run('row.count = row.counter + 1;\nrow.save();\n'), [], 'a longer name is another property');
  });

  it('dotted-chain readers match the regexes they replace, index and groups', () => {
    const lines = ['a.b.c = a.b.c + 1', 'a.b.c = b.c + 1', 'a.b.c = c + 1', 'a.b = a.b', '$a.$b.c = $a.$b.c * 2', 'x1.y = x1.y - 3', 'a.b.c++', 'a . b -= 1', 'a.1b += 1', 'a.b.', '.a.b++', '$$a.b++',
      'a$.b++', 'a.b.c = a.bc + 1', 'a.b.c = a.b.c.d + 1', 'a.b == a.b + 1', 'a.b = a.b ++', 'x.y.z = y.z + 1; y.z.w = z.w + 1', 'é.a.b++', 'a.b.c.d.e = d.e + 1', '1.a.b++', 'a..b++', 'a.b\\t+= 1'];
    for (const line of lines) { same(OLD_SELF, execSelfAssign, line); same(OLD_UPDATE, execUpdateInPlace, line); }
  });

  it('retry-hygiene: a loop that calls something is a retry loop; one that only reads a dotted value is not', async () => {
    const loop = (attempt) => `while (true) {\n  try {\n    ${attempt}\n    break;\n  } catch (e) {\n    log(e);\n  }\n}\n`;
    const run = (attempt) => DRIVERS.retryHygiene({ 'src/a.js': loop(attempt) }).then(names);
    assert.strictEqual((await run('client.send(x);')).length, 1);
    assert.strictEqual((await run('$client.a.b (x);')).length, 1, '`$` receiver, space before the paren');
    assert.strictEqual((await run('const n = a.b.c;')).length, 0, 'a dotted read names no call');
    assert.strictEqual((await run('const n = $1.2;')).length, 0, 'no identifier starts the token');
    assert.strictEqual((await run('const n = JSON.parse(s);')).length, 0, 'a pure call is a bad item, not a retry');
  });

  it('password rules: a comparator definition and a short-bound regex fire; a hashed compare and a long bound are quiet', () => {
    const rules = (src) => findPasswordDefects(src).map((d) => d.rule);
    assert.deepStrictEqual(rules('function comparePassword(input, stored) {\n  return input === stored;\n}\n'), ['plaintext-password-compare']);
    assert.deepStrictEqual(rules('const verifyPassword = (input, stored) => input === stored;\n'), ['plaintext-password-compare']);
    assert.deepStrictEqual(rules('$verifyPassword = (input, stored) => { return input === stored; };\n'), ['plaintext-password-compare']);
    assert.deepStrictEqual(rules('const o = { checkPassword: function (input, stored) { return input === stored; } };\n'), ['plaintext-password-compare']);
    assert.deepStrictEqual(rules('function comparePassword(input, stored) {\n  return bcrypt.compareSync(input, stored);\n}\n'), []);
    assert.deepStrictEqual(rules('function compareName(input, stored) {\n  return input === stored;\n}\n// password\n'), []);
    assert.deepStrictEqual(rules('const passwordRe = /^[a-z]{4}$/;\nif (passwordRe.test(password)) ok();\n'), ['weak-password-policy']);
    assert.deepStrictEqual(rules('const o = { passwordRe: /^[a-z]{4}$/ };\nif (passwordRe.test(password)) ok();\n'), ['weak-password-policy']);
    assert.deepStrictEqual(rules('const passwordRe = /^[a-z]{8,}$/;\nif (passwordRe.test(password)) ok();\n'), []);
    assert.deepStrictEqual(rules('const nameRe = /^[a-z]{4}$/;\nif (nameRe.test(password)) ok();\n'), []);
  });

  it('leftmostMatches reads an alternation of identifier-run arms as one regex does', () => {
    const arms = (text) => [(from) => { const r = /\bfunction\s+(\w+)\(\)/g; r.lastIndex = from; return r.exec(text); }, (from) => execIdentBefore(text, /\s*=\s*1/, from)];
    const old = /\bfunction\s+(\w+)\(\)|\b([\w$]+)\s*=\s*1/g;
    for (const text of ['function f() a = 1 b$c = 1 function g()', '$x = 1 $x = 1', 'function a() = 1', 'q=1q=1 z = 1']) {
      const want = [...text.matchAll(old)].map((m) => [m.index, m[0]]);
      const got = [...leftmostMatches(arms(text))].map(([, m]) => [m.index, m[0]]);
      assert.deepStrictEqual(got, want, text);
    }
  });
});
