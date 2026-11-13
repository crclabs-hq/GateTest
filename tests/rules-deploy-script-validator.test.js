// =============================================================================
// rules-deploy-script-validator.test.js — RULES-DEPLOY 3
//
// deployScriptValidator harvested `curl <URL>` only when the URL followed the
// tool directly, so `curl -fsS http://localhost:3000/api/health` was never read
// and the module reported "No health-check URLs found" as an info PASS. It also
// matched deploy files by `lower.includes('deploy')` and passed when there was
// no deploy script at all.
//
// Control pair (Doctrine 3): every line that fires is beside the look-alike
// that stays quiet.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const DeployScriptValidator = require('../src/modules/deploy-script-validator');
const DeployContract = require('../src/modules/deploy-contract');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function scan(files) {
  const tmp = makeTempDir('gt-rules-dsv-');
  for (const [rel, content] of Object.entries(files)) write(tmp, rel, content);
  const r = makeResult();
  await new DeployScriptValidator().run(r, { projectRoot: tmp });
  return {
    mismatches: r.checks.filter(c => !c.passed && c.name.includes(':mismatch:')).map(c => c.name),
    notChecked: r.checks.some(c => c.notChecked === true),
    names: r.checks.map(c => c.name),
  };
}

const ROUTE = { 'app/health/route.ts': 'export async function GET() { return Response.json({ ok: true }); }' };

describe('deployScriptValidator: the URL is found after any flags', () => {
  test('fires: curl with flags and a value-taking flag before the URL', async () => {
    for (const cmd of [
      'curl -fsS http://localhost:3000/api/health',
      'curl -fsS -H "Accept: application/json" --max-time 5 -o /dev/null -w "%{http_code}" http://localhost:3000/api/health',
      'if curl -sf --retry 5 -XGET http://localhost:3000/api/health; then echo up; fi',
      'wget -qO- http://localhost:3000/api/health',
      'wget --tries=3 -T 5 -O /dev/null http://localhost:3000/api/health',
      'docker exec app curl -fsS http://localhost:3000/api/health',
      'sh -c "curl -fsS http://localhost:3000/api/health"',
    ]) {
      const { mismatches } = await scan({ 'scripts/deploy.sh': `#!/bin/bash\n${cmd}\n`, ...ROUTE });
      assert.deepStrictEqual(mismatches, ['deploy-script-validator:mismatch:/api/health'], cmd);
    }
  });

  test('quiet: the same flagged lines against a route that exists', async () => {
    for (const cmd of [
      'curl -fsS http://localhost:3000/health',
      'curl -fsS -H "Accept: application/json" --max-time 5 -o /dev/null http://localhost:3000/health',
      'wget -qO- http://localhost:3000/health',
    ]) {
      const { mismatches } = await scan({ 'scripts/deploy.sh': `#!/bin/bash\n${cmd}\n`, ...ROUTE });
      assert.deepStrictEqual(mismatches, [], cmd);
    }
  });

  test('quiet: a download is not a health check; an output file is not the URL', async () => {
    const { mismatches } = await scan({
      'scripts/deploy.sh': [
        '#!/bin/bash',
        'curl -fsSL https://api.github.com/repos/o/r/releases/latest -o /tmp/release',
        'curl -fsSL -o /opt/app/tool.tgz https://example.com/tool',
        'echo "curl -sI http://localhost:3000/api/health"',
        'curl -sSL "$RAW_BASE/integrations/husky/pre-push" -o "$T/.husky/pre-push"',
        '',
      ].join('\n'),
      ...ROUTE,
    });
    assert.deepStrictEqual(mismatches, []);
  });

  test('segments: /healthy is not route /health', async () => {
    const { mismatches } = await scan({ 'scripts/deploy.sh': 'curl -fsS http://localhost:3000/healthy\n', ...ROUTE });
    assert.deepStrictEqual(mismatches, ['deploy-script-validator:mismatch:/healthy']);
  });
});

describe('deployScriptValidator: deploy files are matched by path token', () => {
  const PROBE = 'steps:\n  - run: curl -fsS http://localhost:3000/api/health\n';

  test('fires: a deploy directory or deploy-named workflow is read', async () => {
    assert.deepStrictEqual((await scan({ 'ops/deploy/check.yml': PROBE, ...ROUTE })).mismatches,
      ['deploy-script-validator:mismatch:/api/health']);
    assert.deepStrictEqual((await scan({ 'ci/pre-deploy-check.yml': PROBE, ...ROUTE })).mismatches,
      ['deploy-script-validator:mismatch:/api/health']);
  });

  test('quiet: "deployable" / "undeploy" in a name is not a deploy token', async () => {
    assert.deepStrictEqual((await scan({ 'ops/deployable-things.yml': PROBE, 'x.sh': '#!/bin/sh\ntrue\n', ...ROUTE })).mismatches, []);
    assert.deepStrictEqual((await scan({ 'ops/undeploy-map.yml': PROBE, 'x.sh': '#!/bin/sh\ntrue\n', ...ROUTE })).mismatches, []);
  });
});

describe('deployScriptValidator: nothing to read is NOT CHECKED', () => {
  test('fires: no deploy script at all reports not checked, not an info pass', async () => {
    const r = await scan({ 'src/index.js': 'module.exports = {};' });
    assert.strictEqual(r.notChecked, true);
    assert(!r.names.includes('deploy-script-validator:no-health-checks'));
  });

  test('quiet: deploy files read with no health URL is a (counted) pass, not "not checked"', async () => {
    const r = await scan({ 'scripts/deploy.sh': '#!/bin/bash\nnpm run build\n' });
    assert.strictEqual(r.notChecked, false);
    assert(r.names.includes('deploy-script-validator:no-health-checks'));
  });
});

describe('shared tokeniser (exported by deployContract)', () => {
  test('flag values are skipped, redirections and comments ignored', () => {
    const calls = DeployContract.requestCalls('curl -s -o out.txt http://h/a 2>&1 # curl http://h/ignored\n');
    assert.deepStrictEqual(calls.map(c => c.targets), [['http://h/a']]);
  });
});
