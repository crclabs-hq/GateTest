// =============================================================================
// rules-deploy-rollback-honesty.test.js — RULES-DEPLOY 4
//
// The rule: a branch that ANNOUNCES a rollback (echo/printf/log text saying
// "rolled back", "rolling back", "reverted", "restored previous ...") must
// contain, in the SAME failure branch, an action that changes deployed state:
// git checkout/reset/switch/revert, a symlink swap, a service restart, a
// docker/k8s/helm rollback, mv/cp/rsync of a backup, or a database restore.
// Announcing without acting is an error. A real rollback yields an explicit
// passed check naming what it found. No deploy script is NOT CHECKED.
//
// Control pair (Doctrine 3): each script that fires is beside the look-alike
// that stays quiet. The "normal deploy restarts the service earlier" case is
// the trap: the action must be in the announcing branch, not anywhere in the
// file.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const RollbackHonesty = require('../src/modules/rollback-honesty');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

async function scan(files) {
  const tmp = makeTempDir('gt-rules-rollback-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const r = makeResult();
  await new RollbackHonesty().run(r, { projectRoot: tmp });
  return {
    lies: r.checks.filter(c => !c.passed && c.name.startsWith('rollback:announces-without-action')),
    performed: r.checks.filter(c => c.passed && c.name.startsWith('rollback:performed')),
    notChecked: r.checks.some(c => c.notChecked === true),
    r,
  };
}

const DEPLOY_HEAD = '#!/bin/bash\nset -e\nPREV=$(readlink current)\ngit pull origin main\nsystemctl restart app\n';

describe('rollbackHonesty: announcing a rollback without performing one is an error', () => {
  test('fires: health check ends `|| echo "rolled back successfully"`', async () => {
    const { lies, performed } = await scan({
      'deploy.sh': DEPLOY_HEAD + 'curl -fsS http://localhost:3000/health || echo "rolled back successfully"\n',
    });
    assert.strictEqual(lies.length, 1);
    assert.strictEqual(lies[0].severity, 'error');
    assert.match(lies[0].fix || lies[0].message, /deploy\.sh:6/);
    assert.strictEqual(performed.length, 0);
  });

  test('fires: an if-branch that only prints, though the deploy itself restarted the service earlier', async () => {
    const { lies } = await scan({
      'deploy.sh': DEPLOY_HEAD + 'if ! curl -fsS http://localhost:3000/health; then\n  echo "Health check failed, rolling back"\n  exit 1\nfi\n',
    });
    assert.strictEqual(lies.length, 1);
  });

  test('fires: a workflow failure step that prints "Rolled back"', async () => {
    const { lies } = await scan({
      '.github/workflows/deploy.yml': [
        'jobs:', '  d:', '    steps:',
        '      - name: Rollback', '        if: failure()', '        run: |',
        '          echo "Rolled back to the previous release"',
        '      - name: Other', '        run: systemctl restart app', '',
      ].join('\n'),
    });
    assert.strictEqual(lies.length, 1);
  });

  test('fires: a rollback() function that prints and does nothing', async () => {
    const { lies } = await scan({
      'deploy.sh': DEPLOY_HEAD + 'rollback() {\n  echo "rolled back"\n}\ncurl -f http://localhost/health || rollback\n',
    });
    assert.strictEqual(lies.length, 1);
  });
});

describe('rollbackHonesty: announce-only is the lie; anything that can change state is credited', () => {
  const inBranch = (cmd) => DEPLOY_HEAD + `if ! curl -fsS http://localhost:3000/health; then\n  ${cmd}\n  echo "rolled back"\nfi\n`;

  // Each of these, followed by echo "rolled back", is a REAL rollback (B2).
  const REAL = [
    'git reset --hard "$PREV_SHA" && systemctl restart app',
    'ssh deploy@host "git checkout $PREV && systemctl restart app"',
    'ssh host systemctl restart app',
    'ssh host sudo ln -sfn prev current',
    'sudo bash -c "systemctl restart app"',
    'docker exec app sh -c "git checkout prev"',
    'git -C /app checkout prev',
    './deploy.sh $PREV_SHA',
    'fly deploy --image $PREV_IMAGE',
    'npm run deploy -- --prev',
    'ansible-playbook rollback.yml',
    'aws deploy create-deployment --auto-rollback-enabled',
    'rm -rf releases/new',
    'vapi DELETE /vms/$ID',
    'kubectl rollout undo deploy/app',
    'pg_restore -d app backup.dump',
    'mv app.bak app',
    'curl -X POST http://localhost:8080/rollback',
  ];
  for (const cmd of REAL) {
    test(`credited, no error: ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies.map(c => c.name), [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
      assert.match(performed[0].message, /can change deployed state/);
      assert.match(performed[0].message, /not verified to be a correct rollback/);
    });
  }

  test('credited: a local helper called from the failure branch (one level), and a rollback() that deletes through an API', async () => {
    const helper = DEPLOY_HEAD + 'do_it() {\n  git checkout "$PREV_SHA"\n}\nif ! curl -fsS http://localhost/health; then\n  do_it\n  echo "rolled back"\nfi\n';
    assert.deepStrictEqual((await scan({ 'deploy.sh': helper })).lies, []);
    const api = DEPLOY_HEAD + 'rollback() {\n  echo "rolling back"\n  vapi DELETE /vms/$ID\n}\n';
    const r = await scan({ 'deploy.sh': api });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });

  // The true positives stay.
  const LIES = {
    'git status only': 'git status',
    'echo of the command': 'echo "git checkout $PREV"',
    'true': 'true',
    'sleep': 'sleep 1',
    'a commented-out action': '# git checkout "$PREV_SHA"',
    'ssh host echo restart': 'ssh host echo restart',
    'curl without a mutating method': 'curl -fsS http://localhost/status',
  };
  for (const [name, cmd] of Object.entries(LIES)) {
    test(`error: announce-only branch with ${name}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.strictEqual(lies.length, 1, name);
      assert.strictEqual(performed.length, 0, name);
    });
  }

  test('error: a helper that only prints', async () => {
    const body = DEPLOY_HEAD + 'say_it() {\n  echo hi\n}\nif ! curl -fsS http://localhost/health; then\n  say_it\n  echo "rolled back"\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });

  test('error: a case arm, `if false`, a variable message, a deploy transaction', async () => {
    const arm = DEPLOY_HEAD + 'case "$RC" in\n  0) echo ok ;;\n  *)\n    echo "rolled back"\n    ;;\nesac\n';
    assert.strictEqual((await scan({ 'deploy.sh': arm })).lies.length, 1);
    const dead = DEPLOY_HEAD + 'if false; then\n  git checkout "$PREV_SHA"\n  echo "rolled back"\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': dead })).lies.length, 1);
    const variable = DEPLOY_HEAD + 'MSG="rolled back"\ncurl -f http://localhost/health || echo "$MSG"\n';
    assert.strictEqual((await scan({ 'deploy.sh': variable })).lies.length, 1);
    const txn = DEPLOY_HEAD + 'curl -f http://localhost/health || echo "deploy transaction rolled back"\n';
    assert.strictEqual((await scan({ 'deploy.sh': txn })).lies.length, 1);
  });

  test('warning: a swallowed failure followed by a success claim; quiet without the claim', async () => {
    const claim = DEPLOY_HEAD + 'curl -f http://localhost/health || { git checkout "$PREV_SHA" || true; echo "rolled back successfully"; }\n';
    const r = await scan({ 'deploy.sh': claim });
    const w = r.r.checks.filter(c => c.name.startsWith('rollback:swallowed-failure'));
    assert.strictEqual(w.length, 1);
    assert.strictEqual(w[0].severity, 'warning');
    assert.deepStrictEqual(r.lies, []);
    const quiet = DEPLOY_HEAD + 'curl -f http://localhost/health || { git checkout "$PREV_SHA" || true; echo "rolling back"; }\n';
    const q = await scan({ 'deploy.sh': quiet });
    assert.strictEqual(q.r.checks.filter(c => c.name.startsWith('rollback:swallowed-failure')).length, 0);
    assert.strictEqual(q.performed.length, 1);
  });

  const CASES = {
    'git reset to the previous ref + restart': 'if ! curl -fsS http://localhost:3000/health; then\n  echo "rolling back to $PREV_SHA"\n  git reset --hard "$PREV_SHA"\n  systemctl restart app\nfi\n',
    'one-line brace group with a symlink swap': 'curl -fsS http://localhost:3000/health || { echo "reverted to the previous release"; ln -sfn "$PREV" current; }\n',
    'action before the message on the same line': 'curl -fsS http://localhost:3000/health || git checkout "$PREV_SHA" && echo "rolled back"\n',
  };
  for (const [name, body] of Object.entries(CASES)) {
    test(`quiet + passed check: ${name}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': DEPLOY_HEAD + body });
      assert.deepStrictEqual(lies.map(c => c.name), [], name);
      assert.strictEqual(performed.length, 1, name);
    });
  }

  test('quiet + passed check: a rollback function with an action and no message', async () => {
    const { lies, performed } = await scan({
      'deploy.sh': DEPLOY_HEAD + 'rollback() {\n  git checkout "$PREV_SHA"\n  systemctl restart app\n}\ncurl -f http://localhost/health || rollback\n',
    });
    assert.deepStrictEqual(lies, []);
    assert.strictEqual(performed.length, 1);
  });
});

describe('rollbackHonesty: look-alikes that do not announce a DEPLOY rollback stay quiet', () => {
  for (const [name, line] of Object.entries({
    'manual rollback required': 'curl -f http://localhost/health || echo "Deploy failed - manual rollback required"',
    'not rolled back': 'curl -f http://localhost/health || echo "NOT rolled back; page the on-call"',
    'noun, not a claim': 'curl -f http://localhost/health || echo "Deploy failed. See the rollback runbook."',
    'cache restore': 'echo "restored cache for node_modules"',
    'reverting to default config': 'echo "reverting to default config"',
    'a changelog line': 'echo "v1.2: reverted the login change"',
    'stale files': 'echo "Reverting $COUNT stale files"',
    'cache layer': 'echo "restored the previous cache layer"',
    'a DB transaction the engine rolled back (scripts/deploy/deploy-on-box.sh:651)': 'if ! node migrate.js; then\n  echo "migrate apply failed - its transaction rolled back; nothing is swapped" >&2\n  exit 21\nfi',
  })) {
    test(`quiet: ${name}`, async () => {
      const { lies } = await scan({ 'deploy.sh': DEPLOY_HEAD + line + '\n' });
      assert.deepStrictEqual(lies, []);
    });
  }

  test('fires: revert/restore beside a deploy noun is an announcement', async () => {
    for (const msg of ['reverted to the previous release', 'restoring the last known good build', 'Reverting deployment']) {
      const { lies } = await scan({ 'deploy.sh': DEPLOY_HEAD + `curl -f http://localhost/health || echo "${msg}"\n` });
      assert.strictEqual(lies.length, 1, msg);
    }
  });
});

describe('rollbackHonesty: test fixtures are not deploy scripts', () => {
  test('quiet: a *.test.js named deploy-* holding a lying rollback is skipped; the same text in deploy.sh fires', async () => {
    const body = DEPLOY_HEAD + 'curl -f http://localhost/health || echo "rolled back"\n';
    assert.strictEqual((await scan({ 'tests/deploy-rollback.test.js': body, 'deploy.sh': DEPLOY_HEAD })).lies.length, 0);
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('rollbackHonesty: no deploy script is NOT CHECKED', () => {
  test('fires: nothing to read reports not checked, not an info pass', async () => {
    const { notChecked, r } = await scan({ 'src/index.js': 'module.exports = {};\n' });
    assert.strictEqual(notChecked, true);
    assert(!r.checks.some(c => c.name === 'rollback-no-deploy-scripts'));
  });

  test('quiet: a deploy script with no rollback branch is a counted pass', async () => {
    const { notChecked, r } = await scan({ 'deploy.sh': DEPLOY_HEAD });
    assert.strictEqual(notChecked, false);
    assert(r.checks.some(c => c.name === 'rollback-none-found' && c.passed));
  });
});
