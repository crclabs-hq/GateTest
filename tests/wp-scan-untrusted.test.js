'use strict';
/**
 * GT-F.108: the WordPress live-site scan routes run untrusted, like the
 * website grade routes (GT-F.105). They scan a URL anyone can submit in an
 * empty temp workspace, so no repository-committed softening can apply.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GateTest, GateTestRunner } = require('../src/index.js');

const dir = path.join(__dirname, '..', 'website', 'app', 'api', 'wp', 'scan');

describe('the WordPress scan routes build their engine untrusted', () => {
  for (const rel of ['route.ts', path.join('stream', 'route.ts')]) {
    it(`${rel} passes trust: "untrusted"`, () => {
      const src = fs.readFileSync(path.join(dir, rel), 'utf8');
      const ctor = src.slice(src.indexOf('new GateTest(workspace'));
      assert.match(ctor.slice(0, 700), /trust:\s*"untrusted"/);
    });
  }
  it('control: a constructor without the option does not match', () => {
    const fake = 'new GateTest(workspace, { silent: true, hosted: true })';
    assert.doesNotMatch(fake, /trust:\s*"untrusted"/);
  });
});

describe('the engine options the routes pass produce an untrusted runner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-untrusted-'));
  it('hosted + trust untrusted gives an untrusted runner', () => {
    const gt = new GateTest(root, { silent: true, hosted: true, trust: 'untrusted' });
    const r = new GateTestRunner(gt.init().config, { ...gt.options });
    assert.equal(r._trust.untrusted, true);
  });
  it('control: the old options (no trust) are not untrusted', () => {
    const gt = new GateTest(root, { silent: true, hosted: true });
    const r = new GateTestRunner(gt.init().config, { ...gt.options });
    assert.notEqual(r._trust.untrusted, true);
  });
  it('cleanup', () => { fs.rmSync(root, { recursive: true, force: true }); });
});
