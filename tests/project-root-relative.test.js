'use strict';
// A project root written as a relative path gives the same result as the same directory written
// absolutely. Found 2026-11-19: `gatetest --project ../repo --module openapiDrift` resolved no
// router mount (imports are resolved to absolute paths, the file set held relative ones), so a
// documented route was reported as undocumented. The root is made absolute once, at every entry.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { GateTestConfig } = require('../src/core/config');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
function scan(cwd, project) {
  const r = spawnSync(process.execPath, [CLI, '--module', 'openapiDrift', '--format', 'json', '--project', project], {
    cwd, encoding: 'utf8', timeout: 50000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  const report = JSON.parse(r.stdout);
  return report.issues.map((i) => i.ruleId).sort();
}

describe('a relative project root', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-relroot-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('the CLI reports the same findings for a relative and an absolute --project', () => {
    const repo = path.join(tmp, 'repo');
    write(repo, 'openapi.yaml', ['openapi: 3.0.0', 'info:', '  title: A', '  version: "1"', 'paths:', '  /v1/items:', '    get:', '      summary: x', ''].join('\n'));
    write(repo, 'src/items.js', "const router = require('express').Router();\nrouter.get('/', h);\nmodule.exports = router;\n");
    write(repo, 'src/app.js', "const items = require('./items');\napp.use('/v1/items', items);\n");
    const absolute = scan(tmp, repo);
    assert.deepEqual(absolute, [], 'control: the mounted route matches its documented path');
    assert.deepEqual(scan(tmp, 'repo'), absolute);
    assert.deepEqual(scan(path.join(repo, 'src'), '..'), absolute);
  });

  it('the library entry points hold an absolute root', () => {
    const before = process.cwd();
    process.chdir(tmp);
    try {
      fs.mkdirSync(path.join(tmp, 'repo'), { recursive: true });
      const real = fs.realpathSync(path.join(tmp, 'repo'));
      assert.equal(fs.realpathSync(new GateTestConfig('repo').projectRoot), real);
      assert.ok(path.isAbsolute(new GateTestConfig('repo').projectRoot));
      assert.ok(path.isAbsolute(new GateTest('repo').projectRoot));
      assert.ok(path.isAbsolute(new GateTest().projectRoot));
    } finally { process.chdir(before); }
  });
});
