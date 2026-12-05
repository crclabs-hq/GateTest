'use strict';
// Craig 2026-11-30 ("keep the live key exception", PR 10843): since the grace ended only a proven rule blocks,
// EXCEPT a provider-shaped LIVE credential outside a test tree, which always blocks. Control pairs: each
// value that must block sits beside the one that must stay quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const standing = require('../src/core/rule-standing');
const { liveCredentialKind, base62x6, crc32 } = require('../src/core/live-credential-format');
const { GateTest } = require('../src/index');

// Built at runtime: no literal key in this file (the self-scan reads tests too).
const RAND = (n, seed) => {
  let s = seed;
  let o = '';
  const A = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; o += A[s % A.length]; }
  return o;
};
const STRIPE_LIVE = ['sk', 'live', RAND(32, 7)].join('_');
const STRIPE_TEST = ['sk', 'test', RAND(32, 7)].join('_');
const ghToken = (random30) => `ghp_${random30}${base62x6(crc32(random30))}`;
const GH_GOOD = ghToken(RAND(30, 11));
const GH_BAD = `ghp_${RAND(30, 11)}${base62x6((crc32(RAND(30, 11)) + 1) >>> 0)}`;
const HEX40 = 'a3f5c9d1e7b2480615f3a9c7d2e8b4601f2a3c5d';

async function scan(files, mod = 'secrets') {
  const dir = makeTempDir('gt-live-cred-');
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  const prev = process.exitCode;
  const gt = new GateTest(dir, { silent: true, enforceStanding: true }).init();
  const summary = await gt.runModules([mod]);
  process.exitCode = prev;
  const checks = summary.results.flatMap((r) => r.checks).filter((c) => !c.passed && (mod === 'secrets' ? /^secrets:/ : /^security:secret:/).test(c.name) && c.file);
  return { checks, blocking: checks.filter((c) => c.severity === 'error') };
}

describe('standingDecision: a live credential always blocks, an unproven rule does not', () => {
  const unproven = { state: 'unproven', n: 3, bound: 0.4, controlPair: true, reason: 'not yet proven: 3 judged findings' };
  it('block with the stated reason, whatever the standing', () => {
    for (const stamp of [unproven, { ...unproven, state: 'warning' }]) {
      const d = standing.standingDecision(stamp, { enforce: true, liveCredential: true });
      assert.deepEqual(d, { effect: 'block', label: 'live credential — always blocks' });
    }
  });
  it('control: the same stamp without the flag is advisory, never blocking', () => {
    assert.equal(standing.standingDecision(unproven, { enforce: true }).effect, 'warn');
  });
  it('the bar is untouched (G10)', () => {
    assert.equal(standing.PROVEN_BOUND, 0.95);
    assert.equal(standing.MIN_JUDGED, 20);
  });
});

describe('liveCredentialKind: provider formats and checksums', () => {
  it('a live Stripe key and a checksummed GitHub token are live', () => {
    assert.equal(liveCredentialKind(STRIPE_LIVE), 'stripe');
    assert.equal(liveCredentialKind(GH_GOOD), 'github');
  });
  it('control: sk_test_, a bad GitHub checksum and a random 40-hex string are not', () => {
    assert.equal(liveCredentialKind(STRIPE_TEST), null);
    assert.equal(liveCredentialKind(GH_BAD), null);
    assert.equal(liveCredentialKind(HEX40), null);
  });
  it('an AWS key id is live only with its 40-character secret beside it', () => {
    const id = `AKIA${'Q7ZMXWB3NPD5RT2K'}`;
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzXk3b9QqP1';
    assert.equal(secret.length, 40);
    assert.equal(liveCredentialKind(id, { lines: [`id = "${id}"`, `secret = "${secret}"`], i: 0 }), 'aws');
    assert.equal(liveCredentialKind(id, { lines: [`id = "${id}"`], i: 0 }), null);
    assert.equal(liveCredentialKind(id, { lines: [`id = "${id}"`, `x = "${HEX40}"`], i: 0 }), null);
  });
});

describe('the secrets module end to end, standing enforced', () => {
  it('a live Stripe key in src/ blocks, labelled', async () => {
    const { blocking } = await scan({ 'src/pay.js': `const key = '${STRIPE_LIVE}';\nmodule.exports = { key };\n` });
    assert.equal(blocking.length, 1, JSON.stringify(blocking.map((c) => c.name)));
    assert.equal(blocking[0].standingEffect && blocking[0].standingEffect.label, 'live credential — always blocks');
  });
  it('control: the same key in tests/ does not block', async () => {
    const { blocking } = await scan({ 'tests/pay.test.js': `const key = '${STRIPE_LIVE}';\n` });
    assert.equal(blocking.length, 0);
  });
  it('control: sk_test_ in src/ does not block', async () => {
    const { blocking } = await scan({ 'src/pay.js': `const key = '${STRIPE_TEST}';\nmodule.exports = { key };\n` });
    assert.equal(blocking.length, 0);
  });
  it('control: a random 40-character hex string does not block', async () => {
    const { blocking } = await scan({ 'src/h.js': `const digest = '${HEX40}';\nmodule.exports = { digest };\n` });
    assert.equal(blocking.length, 0);
  });
  it('control: a GitHub token with a bad checksum does not block', async () => {
    const { blocking } = await scan({ 'src/g.js': `const t = '${GH_BAD}';\nmodule.exports = { t };\n` });
    assert.equal(blocking.length, 0);
  });
  it('a checksummed GitHub token in src/ blocks', async () => {
    const { blocking } = await scan({ 'src/g.js': `const t = '${GH_GOOD}';\nmodule.exports = { t };\n` });
    assert.equal(blocking.length, 1);
  });
});

describe('the security:secret rule (it owns a vendor-shaped line in a suite) carries the same exception', () => {
  it('a live Stripe key in src/ blocks; the same key in tests/ and sk_test_ in src/ do not', async () => {
    const live = await scan({ 'src/pay.js': `const key = '${STRIPE_LIVE}';\nmodule.exports = { key };\n` }, 'security');
    assert.equal(live.blocking.length, 1, JSON.stringify(live.checks.map((c) => [c.name, c.severity])));
    assert.equal(live.blocking[0].standingEffect && live.blocking[0].standingEffect.label, 'live credential — always blocks');
    const inTests = await scan({ 'tests/pay.test.js': `const key = '${STRIPE_LIVE}';\n` }, 'security');
    assert.equal(inTests.blocking.length, 0);
    const test = await scan({ 'src/pay.js': `const key = '${STRIPE_TEST}';\nmodule.exports = { key };\n` }, 'security');
    assert.equal(test.blocking.length, 0);
  });
  it('a live key in a credential-named slot blocks (only the name-keyed pattern matches); sk_test_ there does not', async () => {
    const restricted = ['rk', 'live', RAND(32, 7)].join('_'); // no vendor pattern in security.js: only the name finds it
    const live = await scan({ 'src/pay.js': `const apiKey = '${restricted}';\nmodule.exports = { apiKey };\n` }, 'security');
    assert.equal(live.blocking.length, 1, JSON.stringify(live.checks.map((c) => [c.name, c.severity])));
    const test = await scan({ 'src/pay.js': `const apiKey = '${STRIPE_TEST}';\nmodule.exports = { apiKey };\n` }, 'security');
    assert.equal(test.checks.length, 1, 'control: the line is still reported');
    assert.equal(test.blocking.length, 0);
  });
});
