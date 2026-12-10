'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { secretBlastRadius } = require('../src/core/secret-history');
const { rotationStepsFor } = require('../src/modules/secret-rotation');

const KEY = ['AKIA', 'Z7Q2XMPL4ABCDE12'].join(''); // fake fixture, split so no literal key is committed
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe' }).toString();

describe('GT-C.22 secret blast radius', () => {
  let dir;
  before(() => {
    dir = makeTempDir('gtc22-');
    g(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.js'), `const k = "${KEY}";\n`);
    g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'one');
    fs.writeFileSync(path.join(dir, 'b.js'), `module.exports = "${KEY}";\n`);
    g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'two');
    fs.writeFileSync(path.join(dir, 'c.js'), 'x\n');
    g(dir, 'add', '.'); g(dir, 'commit', '-qm', 'unrelated');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists both commits with AWS steps and never prints the value', () => {
    const r = secretBlastRadius(dir, KEY, { type: 'AWS Access Key ID' });
    assert.strictEqual(r.state, 'ok');
    assert.deepStrictEqual(r.commits.map((c) => c.path).sort(), ['a.js', 'b.js']);
    assert.strictEqual(new Set(r.commits.map((c) => c.sha)).size, 2);
    assert.ok(r.commits.every((c) => /^\d{4}-/.test(c.date)));
    assert.strictEqual(r.rotation.provider, 'aws');
    assert.ok(r.rotation.steps.length >= 3);
    assert.ok(!JSON.stringify(r).includes(KEY));
  });

  it('control: a value never committed has an empty list', () => {
    assert.deepStrictEqual(secretBlastRadius(dir, ['AKIA', 'ZZZZZZZZZZZZZZZZ'].join(''), { type: 'AWS Credential' }).commits, []);
  });

  it('maps provider types and falls back to generic', () => {
    for (const [t, p] of [['GitHub PAT', 'github'], ['Stripe Live Key', 'stripe'], ['Slack Token', 'slack'], ['Database URL', 'generic'], [undefined, 'generic']]) {
      assert.strictEqual(rotationStepsFor(t).provider, p);
    }
  });

  it('no .git -> not_checked with a reason', () => {
    const d = makeTempDir('gtc22-nogit-');
    const r = secretBlastRadius(d, KEY, {});
    assert.strictEqual(r.state, 'not_checked');
    assert.ok(r.reason.length > 0);
    fs.rmSync(d, { recursive: true, force: true });
  });

  it('shallow clone -> not_checked', () => {
    const d = makeTempDir('gtc22-shallow-');
    execFileSync('git', ['clone', '-q', '--depth', '1', 'file://' + dir, d], { stdio: 'pipe' });
    const r = secretBlastRadius(d, KEY, {});
    assert.strictEqual(r.state, 'not_checked');
    assert.match(r.reason, /shallow/);
    fs.rmSync(d, { recursive: true, force: true });
  });
});
