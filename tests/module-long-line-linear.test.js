const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const WebhookPayloadValidator = require('../src/modules/webhook-payload');
const MoneyFloatModule = require('../src/modules/money-float');
const SecurityModule = require('../src/modules/security');
const PerformanceModule = require('../src/modules/performance');
const { execIdentBefore } = require('../src/core/ident-before');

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
};
const BIG = 900 * 1024;
const SMALL = BIG / 4;

const mkResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });
const cfg = (projectRoot) => ({ projectRoot, getModuleConfig() { return {}; }, get() { return null; }, config: {} });
const noteTooLarge = (r) => r.checks.some((c) => /too large|too big|file size/i.test(`${c.name} ${c.message || ''}`));

// Each driver writes `files` into a scratch repo and runs the module on it; it returns the recorded checks.
const DRIVERS = {
  webhookPayload: async (files) => {
    const root = makeTempDir('gt-longline-wh-'); const r = mkResult();
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
    await new WebhookPayloadValidator().run(r, cfg(root)); removeTempDir(root); return r;
  },
  moneyFloat: async (files) => {
    const root = makeTempDir('gt-longline-mf-'); const r = mkResult();
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
    await new MoneyFloatModule().run(r, cfg(root)); removeTempDir(root); return r;
  },
  security: async (files) => {
    const root = makeTempDir('gt-longline-sec-'); const r = mkResult();
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
    const mod = new SecurityModule(); mod._checkDependencies = () => {};
    await mod.run(r, cfg(root)); removeTempDir(root); return r;
  },
  performance: async (files) => {
    const root = makeTempDir('gt-longline-perf-'); const r = mkResult();
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
    new PerformanceModule()._checkMemoryLeakPatterns(root, r); removeTempDir(root); return r;
  },
};

// What each module must have recorded for a file whose only long line is the run. A prefix keeps the module on the path that reads the
// regex (performance counts listeners only when the file has any).
const PREFIX = {
  webhookPayload: () => '',
  moneyFloat: () => 'const total = price.toFixed(2);\n',
  security: () => '',
  performance: () => 'function mount(c) {\n  window.addEventListener("keydown", onKey);\n  window.addEventListener("scroll", onScroll);\n  document.addEventListener("click", onClick);\n}\n',
};
const FILE = { webhookPayload: 'src/a.js', moneyFloat: 'src/a.js', security: 'src/a.js', performance: 'app/Feed.js' };
const RAN = {
  webhookPayload: (r) => r.checks.some((c) => c.name.startsWith('webhook-payload:')),
  moneyFloat: (r) => r.checks.some((c) => c.name === 'money-float:summary' && c.fileCount === 1),
  security: (r) => r.checks.some((c) => c.name === 'security:source-scan'),
  performance: (r) => r.checks.some((c) => !c.passed && c.name.startsWith('perf:event-cleanup:')),
};

async function timed(name, shape, size) {
  const files = { [FILE[name]]: `${PREFIX[name]()}const x = ${SHAPES[shape](size)};\n` };
  const t0 = process.hrtime.bigint();
  const r = await DRIVERS[name](files);
  return { ms: Number(process.hrtime.bigint() - t0) / 1e6, r };
}
const best = async (name, shape, size, n) => {
  let out = null;
  for (let i = 0; i < n; i++) { const t = await timed(name, shape, size); if (!out || t.ms < out.ms) out = t; }
  return out;
};

describe('engine modules read a 900 KB single-line file in linear time', () => {
  for (const name of Object.keys(DRIVERS)) {
    for (const shape of Object.keys(SHAPES)) {
      it(`${name}: ${shape}`, async () => {
        const small = await best(name, shape, SMALL, 2);
        const big = await best(name, shape, BIG, 2);
        assert.ok(RAN[name](big.r), `${name} did not run on the file: ${big.r.checks.map((c) => c.name).join()}`);
        assert.ok(big.r.checks.length > 0, `${name} recorded no check`);
        assert.ok(!noteTooLarge(big.r), `${name} skipped the file as too large`);
        assert.ok(big.ms < 2000, `${name} took ${big.ms.toFixed(0)} ms on ${shape}`);
        assert.ok(big.ms <= 8 * Math.max(small.ms, 25), `4x input cost ${(big.ms / small.ms).toFixed(1)}x (${small.ms.toFixed(0)} ms -> ${big.ms.toFixed(0)} ms) on ${shape}`);
      });
    }
  }
});

describe('the shipped csrf-disabled regex is linear on every shape', () => {
  const line = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'security.js'), 'utf8').split('\n').find((l) => l.includes("regex: /\\bdisable\\s*\\(\\s*['\"]csrf"));
  assert.ok(line, 'csrf rule line not found');
  const body = line.trim().slice('regex: /'.length, line.trim().lastIndexOf('/gi,'));
  const run = (text) => { const t0 = process.hrtime.bigint(); const n = [...text.matchAll(new RegExp(body, 'gi'))].length; return { n, ms: Number(process.hrtime.bigint() - t0) / 1e6 }; };
  for (const shape of Object.keys(SHAPES)) {
    it(`csrf rule: ${shape}`, () => {
      const small = run(SHAPES[shape](SMALL)); const big = run(SHAPES[shape](BIG));
      assert.strictEqual(big.n, 0);
      assert.ok(big.ms < 2000, `took ${big.ms.toFixed(0)} ms`);
      assert.ok(big.ms <= 8 * Math.max(small.ms, 25), `${small.ms.toFixed(0)} ms -> ${big.ms.toFixed(0)} ms`);
    });
  }
  it('a word of repeated csrf is linear too', () => {
    const w = 'csrf'.repeat(BIG / 4);
    assert.ok(run(w).ms < 2000);
    assert.strictEqual(run(`${w} = false`).n, 1);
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
