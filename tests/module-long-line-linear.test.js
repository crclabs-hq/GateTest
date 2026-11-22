const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');

const WebhookPayloadValidator = require('../src/modules/webhook-payload');
const MoneyFloatModule = require('../src/modules/money-float');
const SecurityModule = require('../src/modules/security');
const PerformanceModule = require('../src/modules/performance');
const RaceConditionModule = require('../src/modules/race-condition');
const RetryHygieneModule = require('../src/modules/retry-hygiene');
const { execIdentBefore, leftmostMatches } = require('../src/core/ident-before');
const { execSelfAssign, execUpdateInPlace } = require('../src/core/dotted-chain');
const { findPasswordDefects } = require('../src/core/password-rules');

// Four rule regexes read `[\w$]+` (or `\w*`) from every position of a long identifier: `.use(` in webhook-payload, `.toFixed(` in
// money-float, `\w*csrf\w*` in security and `addEventListener(` in performance. 64 KB of `$token$`, `a$b` or plain letters took
// 12 s, 34 s, 51 s and 55 s; 256 KB took minutes. Each is now anchored on its literal token and reads the receiver once.
// Each module is run END TO END on a single-line file just under the 1 MiB mark: it must finish quickly, 4x the input must cost at most
// 8x the time, and the module must really have run (checks recorded, no "too large" note). A control pair pins that the real line
// still fires and the idiom beside it stays quiet.

const SHAPES = {
  'a $token$ run': (n) => '$token$'.repeat(Math.ceil(n / 7)).slice(0, n),
  'an a$b run': (n) => 'a$b'.repeat(Math.ceil(n / 3)).slice(0, n),
  'a plain-letter run': (n) => 'a'.repeat(n),
  'an a.b.c. chain': (n) => 'a.b.c.'.repeat(Math.ceil(n / 6)).slice(0, n),
};
// Two more families: the password rules' `name = (a, b) => {` / `name: /re/` starts read `[\\w$]+` from every position of a long
// identifier (the `$token$` and `a$b` shapes; 64 KB took 1.8 s and 4.5 s, 256 KB over a minute), and the race-condition lost-update and
// retry-hygiene call-name regexes re-read a dotted chain from each of its identifiers (the `a.b.c.` shape; 4.4 s and 1.7 s at 64 KB).
const BIG = 900 * 1024;
const SMALL = BIG / 4;

const mkResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });
const cfg = (projectRoot) => ({ projectRoot, getModuleConfig() { return {}; }, get() { return null; }, config: {} });
const noteTooLarge = (r) => r.checks.some((c) => /too large|too big|file size/i.test(`${c.name} ${c.message || ''}`));

// Each runner runs one module on a scratch repo that already holds the files and records into `r`. Writing the repo is NOT part of the
// run: the timed region (below) is the module's own work, its file reads included.
const RUNNERS = {
  webhookPayload: (root, r) => new WebhookPayloadValidator().run(r, cfg(root)),
  moneyFloat: (root, r) => new MoneyFloatModule().run(r, cfg(root)),
  security: (root, r) => { const mod = new SecurityModule(); mod._checkDependencies = () => {}; return mod.run(r, cfg(root)); },
  securityPasswords: (root, r) => RUNNERS.security(root, r),
  raceCondition: (root, r) => new RaceConditionModule().run(r, cfg(root)),
  retryHygiene: (root, r) => new RetryHygieneModule().run(r, cfg(root)),
  performance: (root, r) => { new PerformanceModule()._checkMemoryLeakPatterns(root, r); },
};
const writeScratch = (name, files) => {
  const root = makeTempDir(`gt-longline-${name}-`);
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
  return root;
};
// Each driver writes `files` into a scratch repo and runs the module on it; it returns the recorded checks.
const DRIVERS = Object.fromEntries(Object.keys(RUNNERS).map((name) => [name, async (files) => {
  const root = writeScratch(name, files); const r = mkResult();
  try { await RUNNERS[name](root, r); } finally { removeTempDir(root); }
  return r;
}]));

// What each module must have recorded for a file whose only long line is the run. A prefix keeps the module on the path that reads the
// regex (performance counts listeners only when the file has any).
const PREFIX = {
  webhookPayload: () => '',
  moneyFloat: () => 'const total = price.toFixed(2);\n',
  security: () => '',
  // The password rules only run on a file that names a password.
  securityPasswords: () => 'const password = 1;\n',
  raceCondition: () => 'row.count = row.count + 1;\nawait row.save();\n',
  retryHygiene: () => '',
  performance: () => 'function mount(c) {\n  window.addEventListener("keydown", onKey);\n  window.addEventListener("scroll", onScroll);\n  document.addEventListener("click", onClick);\n}\n',
};
// The retry rule reads the long line only inside a loop's attempt, so it is written there (`client.send(x)` keeps the loop a retry).
const BODY = { retryHygiene: (long) => `while (true) {\n  try {\n    const x = ${long};\n    client.send(x);\n    break;\n  } catch (e) {\n    log(e);\n  }\n}\n` };
const FILE = { webhookPayload: 'src/a.js', moneyFloat: 'src/a.js', security: 'src/a.js', securityPasswords: 'src/a.js', raceCondition: 'src/a.js', retryHygiene: 'src/a.js', performance: 'app/Feed.js' };
const RAN = {
  webhookPayload: (r) => r.checks.some((c) => c.name.startsWith('webhook-payload:')),
  moneyFloat: (r) => r.checks.some((c) => c.name === 'money-float:summary' && c.fileCount === 1),
  security: (r) => r.checks.some((c) => c.name === 'security:source-scan'),
  securityPasswords: (r) => r.checks.some((c) => c.name === 'security:source-scan'),
  raceCondition: (r) => r.checks.some((c) => c.name === 'race-condition:summary' && /1 file\(s\)/.test(c.message)) && r.checks.some((c) => !c.passed && c.name.startsWith('race-condition:lost-update:')),
  retryHygiene: (r) => r.checks.some((c) => c.name === 'retry-hygiene:summary' && /1 file\(s\)/.test(c.message)) && r.checks.some((c) => !c.passed && c.name.startsWith('retry-hygiene:no-delay-loop:')),
  performance: (r) => r.checks.some((c) => !c.passed && c.name.startsWith('perf:event-cleanup:')),
};

// The clock is the CPU time of the thread that runs the module (tests/helpers/bounded-work.js), not the wall clock: a loaded machine or a
// saturated shared CI runner stretches wall time (4x input "cost 11x" at load 47 with no slow path) and takes nothing off CPU time. The
// scratch repo is written before the clock starts; the sampler keeps the minimum over many samples. `maxEscalation: 1` keeps the 900 KB
// window (the climb would double it). The bound is bounded-work's k^1.5 for k = 4, that is 8x, which is the old 8x without its 25 ms floor
// (CPU time of 100+ ms work needs none); a quadratic path is x16 and stays far over it.
const growth = async (name, shape, label) => {
  const long = (size) => SHAPES[shape](size);
  const roots = []; const results = {};
  const makeWork = (size) => {
    const files = { [FILE[name]]: BODY[name] ? BODY[name](long(size)) : `${PREFIX[name]()}const x = ${long(size)};\n` };
    const root = writeScratch(name, files); roots.push(root);
    return async () => { const r = mkResult(); await RUNNERS[name](root, r); results[size] = r; };
  };
  try {
    const m = await assertNotSuperlinear(assert, label, makeWork, { sizes: [SMALL, BIG], maxEscalation: 1 });
    return { m, r: results[BIG] };
  } finally { for (const root of roots) removeTempDir(root); }
};

describe('engine modules read a 900 KB single-line file in linear time', () => {
  for (const name of Object.keys(DRIVERS)) {
    for (const shape of Object.keys(SHAPES)) {
      it(`${name}: ${shape}`, async () => {
        const { m, r } = await growth(name, shape, `${name}: ${shape}`);
        assert.ok(RAN[name](r), `${name} did not run on the file: ${r.checks.map((c) => c.name).join()}`);
        assert.ok(r.checks.length > 0, `${name} recorded no check`);
        assert.ok(!noteTooLarge(r), `${name} skipped the file as too large`);
        const small = { ms: m.tSmall }; const big = { ms: m.tLarge }; // CPU ms
        assert.ok(big.ms < 2000, `${name} took ${big.ms.toFixed(0)} ms on ${shape}`);
        assert.ok(m.ratio < 8, `4x input cost ${m.ratio.toFixed(1)}x CPU (${small.ms.toFixed(0)} ms -> ${big.ms.toFixed(0)} ms) on ${shape}`);
        // The helper above has no small-time floor; the old floored form is kept as the looser second bound.
        assert.ok(big.ms <= 8 * Math.max(small.ms, 25), `4x input cost ${(big.ms / small.ms).toFixed(1)}x (${small.ms.toFixed(0)} ms -> ${big.ms.toFixed(0)} ms) on ${shape}`);
      });
    }
  }
});

describe('the shipped csrf-disabled regex is linear on every shape', () => {
  const line = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'security.js'), 'utf8').split('\n').find((l) => l.includes("regex: /\\bdisable\\s*\\(\\s*['\"]csrf"));
  assert.ok(line, 'csrf rule line not found');
  const body = line.trim().slice('regex: /'.length, line.trim().lastIndexOf('/gi,'));
  const count = (text) => [...text.matchAll(new RegExp(body, 'gi'))].length;
  const cpuMs = (fn) => { const c0 = cpuClock(); fn(); return cpuClock() - c0; };
  for (const shape of Object.keys(SHAPES)) {
    it(`csrf rule: ${shape}`, async () => {
      assert.strictEqual(count(SHAPES[shape](BIG)), 0);
      const m = await assertNotSuperlinear(assert, `csrf rule: ${shape}`, (size) => { const text = SHAPES[shape](size); return () => count(text); }, { sizes: [SMALL, BIG], maxEscalation: 1 });
      assert.ok(m.tLarge < 2000, `took ${m.tLarge.toFixed(0)} ms of CPU`);
      assert.ok(m.ratio < 8, `${m.tSmall.toFixed(0)} ms -> ${m.tLarge.toFixed(0)} ms of CPU`);
    });
  }
  it('a word of repeated csrf is linear too', () => {
    const w = 'csrf'.repeat(BIG / 4);
    assert.ok(cpuMs(() => count(w)) < 2000);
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

  it('execIdentBefore reads `\\b([\\w$]+)<tail>` as the regex did', () => {
    const tail = /\s*\.\s*listen\s*\(/;
    const old = /\b([\w$]+)\s*\.\s*listen\s*\(/;
    for (const line of ['app.listen(3000)', '$app.listen(3000)', 'a$b . listen (1)', 'x.y.listen(1)', 'listen(3000)', 'foo().listen(1)', '$.listen(1)', 'é1.listen(1)']) {
      const a = old.exec(line); const b = execIdentBefore(line, tail);
      assert.deepStrictEqual(b && [b.index, b[0], b[1]], a && [a.index, a[0], a[1]], line);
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
