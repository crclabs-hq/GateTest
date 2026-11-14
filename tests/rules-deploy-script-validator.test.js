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
    r,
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

describe('deployScriptValidator: nothing of this kind is NOT APPLICABLE (not "not checked")', () => {
  const noHealth = (r) => r.r.checks.find(c => c.name === 'deploy-script-validator:no-health-checks');
  test('no deploy script at all: one passing info check marked notApplicable (same shape as origin/fix/not-checked-one-definition)', async () => {
    const r = await scan({ 'src/index.js': 'module.exports = {};' });
    const c = noHealth(r);
    assert(c && c.passed && c.notApplicable === true && c.severity === 'info');
    assert.strictEqual(c.message, 'No health-check URLs found in deploy/CI scripts');
    assert.strictEqual(r.notChecked, false);
  });

  test('deploy files with no health URL: the same check', async () => {
    const r = await scan({ 'scripts/deploy.sh': '#!/bin/bash\nnpm run build\n' });
    assert(noHealth(r) && noHealth(r).notApplicable === true);
    assert.strictEqual(r.notChecked, false);
  });
});

describe('a here-string (<<<) does not hide the rest of the script', () => {
  test('fires: the URL after `read x <<< "$y"` is harvested; control: one inside a here-document is not', async () => {
    const after = await scan({ 'scripts/deploy.sh': 'read x <<< "$y"\ncurl -fsS http://localhost:3000/api/health\n', ...ROUTE });
    assert.deepStrictEqual(after.mismatches, ['deploy-script-validator:mismatch:/api/health']);
    const inDoc = await scan({ 'scripts/deploy.sh': 'cat <<EOF\ncurl -fsS http://localhost:3000/api/health\nEOF\n', ...ROUTE });
    assert.deepStrictEqual(inDoc.mismatches, []);
  });
});

describe('YAML block scalars: a here-document ends at its own block (deployScriptValidator)', () => {
  const wf = (steps) => `jobs:\n  deploy:\n    steps:\n${steps}`;
  const yml = (steps, name = '.github/workflows/deploy.yml') => scan({ [name]: wf(steps), ...ROUTE });
  const CURL = (p) => `          curl -fsS http://localhost:3000${p}`;

  test('the URL after an indented-terminator here-document is found; step 2 is not hidden; an unterminated one hides only its block', async () => {
    assert.deepStrictEqual((await yml(['      - run: |', '          cat <<EOF', '          note', '          EOF', CURL('/api/health'), ''].join('\n'))).mismatches, ['deploy-script-validator:mismatch:/api/health']);
    const two = ['      - run: |', '          cat <<EOF', '          never closed', CURL('/api/hidden'), '      - run: |', CURL('/api/health'), ''].join('\n');
    assert.deepStrictEqual((await yml(two)).mismatches, ['deploy-script-validator:mismatch:/api/health']);
  });
  test('`cat <<EOF >> $GITHUB_ENV` then lines; `run: >`; a `script:` list item', async () => {
    assert.deepStrictEqual((await yml(['      - run: |', '          cat <<EOF >> $GITHUB_ENV', '          A=1', '          EOF', CURL('/api/health'), ''].join('\n'))).mismatches, ['deploy-script-validator:mismatch:/api/health']);
    assert.deepStrictEqual((await yml(['      - run: >', CURL('/api/health'), ''].join('\n'))).mismatches, ['deploy-script-validator:mismatch:/api/health']);
    const list = await scan({ 'scripts/ci-deploy.yml': 'deploy:\n  script:\n    - |\n      cat <<EOF\n      x\n      EOF\n      curl -fsS http://localhost:3000/api/health\n', ...ROUTE });
    assert.deepStrictEqual(list.mismatches, ['deploy-script-validator:mismatch:/api/health']);
  });
  test('control: a plain .sh with an INDENTED terminator keeps the body going; an exact one ends it', async () => {
    assert.deepStrictEqual((await scan({ 'scripts/deploy.sh': 'cat <<EOF\nbody\n  EOF\ncurl -fsS http://localhost:3000/api/health\n', ...ROUTE })).mismatches, []);
    assert.deepStrictEqual((await scan({ 'scripts/deploy.sh': 'cat <<EOF\nbody\nEOF\ncurl -fsS http://localhost:3000/api/health\n', ...ROUTE })).mismatches, ['deploy-script-validator:mismatch:/api/health']);
  });
});

describe('shared tokeniser (exported by deployContract)', () => {
  test('flag values are skipped, redirections and comments ignored', () => {
    const calls = DeployContract.requestCalls('curl -s -o out.txt http://h/a 2>&1 # curl http://h/ignored\n');
    assert.deepStrictEqual(calls.map(c => c.targets), [['http://h/a']]);
  });
});
