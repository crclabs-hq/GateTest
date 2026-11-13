'use strict';
/**
 * ADR-011: our own corpus scripts scan third-party code with no owner key, so
 * they must run the CLI through the first-party wrapper or every licensed
 * module silently drops out of the measurement (Doctrine 2). Source pins plus
 * a behavioural control: the wrapper grants the entitlement, bin/gatetest.js
 * on a repo with no owner and no key does not.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('scripts that scan third-party code take the first-party grant', () => {
  for (const rel of ['scripts/real-world-precision.js', 'scripts/determinism-check.js', 'scripts/head-to-head.js']) {
    it(`${rel} spawns scripts/lib/first-party-cli.js, not bin/gatetest.js`, () => {
      const src = read(rel);
      assert.match(src, /const GATETEST = path\.join\(ROOT, 'scripts', 'lib', 'first-party-cli\.js'\)/);
      assert.ok(!/path\.join\(ROOT, 'bin', 'gatetest\.js'\)/.test(src), 'no second path to the bare CLI');
    });
  }

  it('the wrapper takes the grant from licensed-modules and then runs the CLI', () => {
    const src = read('scripts/lib/first-party-cli.js');
    assert.match(src, /require\('\.\.\/\.\.\/src\/core\/licensed-modules'\)\.grantFirstParty\(\)/);
    assert.match(src, /require\('\.\.\/\.\.\/bin\/gatetest\.js'\)/);
  });

  it('no environment variable, flag or config key grants it: grantFirstParty is the only writer', () => {
    const src = read('src/core/licensed-modules.js');
    assert.strictEqual((src.match(/firstPartyGranted = true/g) || []).length, 1);
    assert.ok(!/process\.env\.GATETEST_FIRST_PARTY|--first-party/.test(src + read('bin/gatetest.js')));
  });
});

describe('behaviour: the wrapper runs noSlop on a repo with no owner and no key', () => {
  function project() {
    const root = makeTempDir('gt-fp-');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'A.tsx'), 'export const A = () => <div className="text-[10px]">x</div>;\n');
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"p","version":"1.0.0","devDependencies":{"tailwindcss":"3.0.0"}}');
    return root;
  }
  const run = (cli, root) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, cli), '--module', 'noSlop', '--format', 'json', '--project', root], {
      encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_API_KEY: '', GATETEST_ADMIN: '', ...tempDirEnv(makeTempDir('gt-fp-tmp-')) },
    });
    return JSON.parse(r.stdout).modules.list[0];
  };

  it('control: the bare CLI reports noSlop as not checked', () => {
    const m = run('bin/gatetest.js', project());
    assert.strictEqual(m.status, 'skipped');
    assert.strictEqual(m.notChecked, true);
  });

  it('the first-party wrapper runs it', () => {
    const m = run('scripts/lib/first-party-cli.js', project());
    assert.notStrictEqual(m.status, 'skipped');
  });
});
