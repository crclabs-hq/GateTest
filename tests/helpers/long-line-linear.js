'use strict';
// The table, runners and growth driver of the long-line linearity tests, shared by the three files that split it (the runner's
// timeout is per FILE: one file for every module took 33-40 s alone and timed out at 60 s on a loaded merge-gate runner).
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./tmp-dir');
const { assertNotSuperlinear, cpuClock } = require('./bounded-work');

const WebhookPayloadValidator = require('../../src/modules/webhook-payload');
const MoneyFloatModule = require('../../src/modules/money-float');
const SecurityModule = require('../../src/modules/security');
const PerformanceModule = require('../../src/modules/performance');
const RaceConditionModule = require('../../src/modules/race-condition');
const RetryHygieneModule = require('../../src/modules/retry-hygiene');
const { execIdentBefore, leftmostMatches } = require('../../src/core/ident-before');
const { execSelfAssign, execUpdateInPlace } = require('../../src/core/dotted-chain');
const { findPasswordDefects } = require('../../src/core/password-rules');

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
// window (the climb would double it), and `runs: 3, maxRounds: 6` bounds sampling rounds on ~90 ms end-to-end module runs so CI jitter
// cannot multiply wall time past the 60 s per-file timeout while still confirming any near-miss or quadratic path (x16 >> x8).
const growth = async (name, shape, label, t = null) => {
  const long = (size) => SHAPES[shape](size);
  const roots = []; const results = {};
  const cleanup = () => {
    while (roots.length) removeTempDir(roots.pop());
  };
  if (t && typeof t.after === 'function') t.after(cleanup);
  const onTermSignal = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGTERM', onTermSignal);
  process.once('SIGINT', onTermSignal);
  const makeWork = (size) => {
    const files = { [FILE[name]]: BODY[name] ? BODY[name](long(size)) : `${PREFIX[name]()}const x = ${long(size)};\n` };
    const root = writeScratch(name, files); roots.push(root);
    return async () => { const r = mkResult(); await RUNNERS[name](root, r); results[size] = r; };
  };
  try {
    const m = await assertNotSuperlinear(assert, label, makeWork, { sizes: [SMALL, BIG], maxEscalation: 1, runs: 3, maxRounds: 6 });
    return { m, r: results[BIG] };
  } finally {
    process.off('SIGTERM', onTermSignal);
    process.off('SIGINT', onTermSignal);
    cleanup();
  }
};

// One test per shape for each named module: the whole file's work is the modules it names.
const defineGrowthTests = (describe, it, title, names) => {
  describe(title, () => {
    for (const name of names) {
      for (const shape of Object.keys(SHAPES)) {
        it(`${name}: ${shape}`, async (t) => {
          const { m, r } = await growth(name, shape, `${name}: ${shape}`, t);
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
};

module.exports = { SHAPES, BIG, SMALL, DRIVERS, growth, defineGrowthTests, cpuClock, assertNotSuperlinear, RUNNERS };
