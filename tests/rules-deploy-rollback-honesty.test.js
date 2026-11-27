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

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

const RollbackHonesty = require('../src/modules/rollback-honesty');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

async function scan(files) {
  const tmp = makeTempDir('gt-rules-rollback-');
  try {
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
  } finally {
    removeTempDir(tmp);
  }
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
      // Its own paragraph: the deploy lines above must not credit an action.
      const { lies } = await scan({ 'deploy.sh': DEPLOY_HEAD + '\n' + line + '\n' });
      assert.deepStrictEqual(lies, []);
    });
  }

  test('control: the isolation is real - a bare announcement on its own paragraph does fire', async () => {
    assert.strictEqual((await scan({ 'deploy.sh': DEPLOY_HEAD + '\necho "rolled back"\n' })).lies.length, 1);
    assert.strictEqual((await scan({ 'deploy.sh': DEPLOY_HEAD + '\necho "reverted to the previous release"\n' })).lies.length, 1);
  });

  test('fires: revert/restore beside a deploy noun is an announcement', async () => {
    for (const msg of ['reverted to the previous release', 'restoring the last known good build', 'Reverting deployment']) {
      const { lies } = await scan({ 'deploy.sh': DEPLOY_HEAD + `curl -f http://localhost/health || echo "${msg}"\n` });
      assert.strictEqual(lies.length, 1, msg);
    }
  });
});

describe('rollbackHonesty: literal-false branches and case arms', () => {
  const FAIL = (inner) => DEPLOY_HEAD + `if ! curl -fsS http://localhost/health; then\n${inner}\nfi\n`;

  test('error: an action under `if false` / `if ! true` / `if [ 0 -eq 1 ]` never runs (one-line and multi-line, announcement after the fi)', async () => {
    for (const guard of ['false', '! true', '[ 0 -eq 1 ]', '[ 1 -eq 0 ]']) {
      const oneLine = FAIL(`  if ${guard}; then git checkout "$PREV"; fi\n  echo "rolled back"`);
      const multi = FAIL(`  if ${guard}; then\n    git checkout "$PREV"\n  fi\n  echo "rolled back"`);
      const top = DEPLOY_HEAD.replace('systemctl restart app\n', '') + `\nif ${guard}; then git checkout "$PREV"; fi\necho "rolled back"\n`;
      for (const body of [oneLine, multi, top]) {
        const { lies, performed } = await scan({ 'deploy.sh': body });
        assert.strictEqual(lies.length, 1, `${guard}\n${body}`);
        assert.strictEqual(performed.length, 0, guard);
      }
    }
  });

  test('credited: the same lines under `if true`, a real condition, or the else of `if false`', async () => {
    for (const head of ['if true; then', 'if [ -n "$PREV" ]; then']) {
      const { lies, performed } = await scan({ 'deploy.sh': FAIL(`  ${head} git checkout "$PREV"; fi\n  echo "rolled back"`) });
      assert.deepStrictEqual(lies, [], head);
      assert.strictEqual(performed.length, 1, head);
    }
    const els = FAIL('  if false; then true; else git checkout "$PREV"; fi\n  echo "rolled back"');
    assert.deepStrictEqual((await scan({ 'deploy.sh': els })).lies, []);
  });

  test('error: a case arm that only prints is not saved by an action in ANOTHER arm; credited when the action is in its own arm', async () => {
    const other = DEPLOY_HEAD + 'case "$RC" in\n  0) git checkout "$PREV" ;;\n  *)\n    echo "rolled back"\n    ;;\nesac\n';
    assert.strictEqual((await scan({ 'deploy.sh': other })).lies.length, 1);
    const sameArm = DEPLOY_HEAD + 'case "$RC" in\n  0) echo ok ;;\n  *)\n    git checkout "$PREV"\n    echo "rolled back"\n    ;;\nesac\n';
    const r = await scan({ 'deploy.sh': sameArm });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });
});

describe('rollbackHonesty: an outcome report nested in a failure branch shares that branch (scripts/self-deploy.sh:363)', () => {
  const NESTED = (rollback) => DEPLOY_HEAD + `if [ "$DEPLOY_FAILED" = "1" ]; then\n${rollback}  if [ "$ok" = "1" ]; then\n    notify_step "rollback" "succeeded"\n  fi\nfi\n`;
  test('credited: the outer failure branch reset the checkout before the nested report', async () => {
    const r = await scan({ 'deploy.sh': NESTED('  git reset --hard "$PREV_SHA"\n  systemctl restart app\n') });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });
  test('error: the same nesting with nothing in the outer failure branch but prints', async () => {
    assert.strictEqual((await scan({ 'deploy.sh': NESTED('  echo "deploy failed"\n') })).lies.length, 1);
  });
  test('error: an outer branch that is NOT a failure branch does not lend its actions', async () => {
    const body = DEPLOY_HEAD + 'if [ "$MODE" = "fast" ]; then\n  git reset --hard "$PREV_SHA"\n  if [ "$ok" = "1" ]; then\n    echo "rolled back"\n  fi\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('rollbackHonesty: a notification or probe is not a rollback; an unknown project command is', () => {
  const inBranch = (cmd) => DEPLOY_HEAD + `if ! curl -fsS http://localhost:3000/health; then\n  ${cmd}\n  echo "rolled back"\nfi\n`;
  const NOTIFY = [
    'curl -s -X POST https://hooks.slack.com/services/T/B/x -d \'{"text":"hi"}\'',
    'gh issue comment 1 -b "failed"',
    'nc -z host 22',
    'ping -c1 host',
    'touch /tmp/rolledback',
    'notify-slack "deploy failed"',
    'mail -s "deploy failed" ops@example.com </dev/null',
    'stat current',
    'uname -a',
    'id',
  ];
  for (const cmd of NOTIFY) {
    test(`error: ${cmd} + echo is still announce-only`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.strictEqual(lies.length, 1, cmd);
      assert.strictEqual(performed.length, 0, cmd);
    });
  }

  const ACTIONS = [
    './deploy.sh $PREV_SHA',
    'fly deploy --image $PREV_IMAGE',
    'frobnicate --now',
    'curl -X POST http://localhost:8080/rollback',
    'curl -X POST https://api.vercel.com/v13/deployments/x/rollback',
    'touch /var/app/current/RESTART',
  ];
  for (const cmd of ACTIONS) {
    test(`credited: ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies, [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
    });
  }

  test('credited: a mutating curl to a host the script deploys to (its ssh target)', async () => {
    const body = DEPLOY_HEAD + 'ssh deploy@prod.example.com uptime\nif ! curl -fsS http://localhost/health; then\n  curl -X POST https://prod.example.com/admin/rollback\n  echo "rolled back"\nfi\n';
    const { lies, performed } = await scan({ 'deploy.sh': body });
    assert.deepStrictEqual(lies, []);
    assert.strictEqual(performed.length, 1);
  });
});

describe('rollbackHonesty: a request to a deploy API or hook is an action; only a KNOWN chat/alert host is a notification', () => {
  const inBranch = (cmd) => DEPLOY_HEAD + `if ! curl -fsS http://localhost:3000/health; then\n  ${cmd}\n  echo "rolled back"\nfi\n`;
  const ACTIONS = [
    'curl -X POST "$DEPLOY_HOOK"',
    'curl -X POST $RENDER_HOOK',
    'curl -X POST "$WEBHOOK_URL"',
    'curl -X POST https://deploy.internal.example/rollback',
    'curl -X POST https://argocd.example.com/api/v1/applications/a/rollback',
    'curl -X POST https://jenkins.example.com/job/rollback/build',
    'curl -X POST https://api.machines.dev/v1/apps/a/machines/m/start',
    'curl -X POST http://10.0.0.5/rollback',
    'curl -X PUT https://a.example.com/switch',
    'wget --method=POST https://deploy.example.com/rollback',
    'curl -X POST https://api.example.com/promote',
    'curl -X PUT http://x/y',
  ];
  for (const cmd of ACTIONS) {
    test(`credited (an action): ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies, [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
    });
  }

  const CHAT = [
    'curl -s -X POST https://hooks.slack.com/services/T/B/x -d \'{"text":"hi"}\'',
    'curl -X POST "$SLACK_WEBHOOK" -d "msg"',
    'curl -X POST $DISCORD_URL -d "msg"',
    'curl -X POST https://discord.com/api/webhooks/1/x -d "msg"',
    'curl -X POST https://example.webhook.office.com/webhookb2/x -d "msg"',
    'curl -X POST https://events.pagerduty.com/v2/enqueue -d "x"',
    'curl -X POST https://hc-ping.com/abc-uuid/fail',
    'curl -X POST https://api.telegram.org/bot1/sendMessage -d "x"',
    'curl -X POST https://o1.ingest.sentry.io/api/1/store/ -d "x"',
    'curl -X POST $ALERT_URL -d "x"',
  ];
  for (const cmd of CHAT) {
    test(`announce-only (a notification): ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.strictEqual(lies.length, 1, cmd);
      assert.strictEqual(performed.length, 0, cmd);
    });
  }

  test('control pair: $DEPLOY_HOOK is credited and $SLACK_WEBHOOK is not', async () => {
    assert.strictEqual((await scan({ 'deploy.sh': inBranch('curl -X POST "$DEPLOY_HOOK"') })).lies.length, 0);
    assert.strictEqual((await scan({ 'deploy.sh': inBranch('curl -X POST "$SLACK_WEBHOOK"') })).lies.length, 1);
  });
});

describe('rollbackHonesty: every case-arm layout keeps an arm apart from the others', () => {
  const HEAD = '#!/bin/bash\nPREV=$(cat prev)\n';
  const LAYOUTS = {
    'pattern on its own line, `;;` on its own line': 'case "$RC" in\n  fail)\n    echo "rolled back"\n    ;;\n  ok)\n    git checkout "$PREV"\n    ;;\nesac\n',
    'body line with a trailing `;;`': 'case "$RC" in\n  fail)\n    echo "rolled back" ;;\n  ok)\n    git checkout "$PREV" ;;\nesac\n',
    '`;&` on its own line': 'case "$RC" in\n  fail)\n    echo "rolled back"\n    ;&\n  ok)\n    git checkout "$PREV"\n    ;;\nesac\n',
    '`;;&` on its own line': 'case "$RC" in\n  fail)\n    echo "rolled back"\n    ;;&\n  ok)\n    git checkout "$PREV"\n    ;;\nesac\n',
    'pattern and body on one line, `;;` below': 'case "$RC" in\n  fail) echo "rolled back"\n    ;;\n  ok) git checkout "$PREV" ;;\nesac\n',
    'pattern on its own line, trailing `;;`, one-line next arm': 'case "$RC" in\n  fail)\n    echo "rolled back" ;;\n  ok) git checkout "$PREV" ;;\nesac\n',
    'nested case': 'case "$A" in\n  x)\n    case "$B" in\n      fail)\n        echo "rolled back"\n        ;;\n      ok)\n        git checkout "$PREV"\n        ;;\n    esac\n    ;;\nesac\n',
    'everything on one line': 'case "$RC" in fail) echo "rolled back" ;; ok) git checkout "$PREV" ;; esac\n',
  };
  for (const [name, body] of Object.entries(LAYOUTS)) {
    test(`error: an action in ANOTHER arm does not credit the announce-only arm: ${name}`, async () => {
      const r = await scan({ 'deploy.sh': HEAD + body });
      assert.strictEqual(r.lies.length, 1, name);
      assert.strictEqual(r.performed.length, 0, name);
    });
    test(`credited: the action in the SAME arm: ${name}`, async () => {
      const same = HEAD + body.replace('echo "rolled back"', 'git checkout "$PREV"; echo "rolled back"').replace('git checkout "$PREV"\n', 'echo ok\n').replace('git checkout "$PREV" ;;', 'echo ok ;;');
      const r = await scan({ 'deploy.sh': same });
      assert.deepStrictEqual(r.lies, [], name);
      assert.strictEqual(r.performed.length, 1, name);
    });
  }
});

describe('rollbackHonesty: a nested case inherits what ran earlier in every enclosing arm', () => {
  const H = '#!/bin/bash\nPREV=$(cat prev)\n';
  const NESTED = (outerBefore, outerAfter, sibling) =>
    H + `case "$A" in\n  fail)\n${outerBefore}    case "$B" in\n      x)\n        echo "rolled back"\n        ;;\n    esac\n${outerAfter}    ;;\n  ok)\n${sibling}    ;;\nesac\n`;

  test('credited: an action in the enclosing arm BEFORE the nested case', async () => {
    const r = await scan({ 'deploy.sh': NESTED('    git checkout "$PREV"\n', '', '    echo fine\n') });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });

  test('credited through two levels of nesting (every enclosing arm is climbed)', async () => {
    const body = H + 'case "$A" in\n  fail)\n    git checkout "$PREV"\n    case "$B" in\n      x)\n        case "$C" in\n          y)\n            echo "rolled back"\n            ;;\n        esac\n        ;;\n    esac\n    ;;\nesac\n';
    assert.deepStrictEqual((await scan({ 'deploy.sh': body })).lies, []);
  });

  test('error: the action is only in a SIBLING outer arm', async () => {
    const r = await scan({ 'deploy.sh': NESTED('', '', '    git checkout "$PREV"\n') });
    assert.strictEqual(r.lies.length, 1);
    assert.strictEqual(r.performed.length, 0);
  });

  test('error: an action in the enclosing arm AFTER the nested case is not credited (same rule as an if-block: only what ran BEFORE counts)', async () => {
    const r = await scan({ 'deploy.sh': NESTED('', '    git checkout "$PREV"\n', '    echo fine\n') });
    assert.strictEqual(r.lies.length, 1);
    const ifBlock = H + 'if [ "$DEPLOY_FAILED" = 1 ]; then\n  if [ "$ok" = 1 ]; then\n    echo "rolled back"\n  fi\n  git checkout "$PREV"\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': ifBlock })).lies.length, 1);
  });
});

describe('rollbackHonesty: case-arm boundaries that used to leak', () => {
  const H = '#!/bin/bash\nPREV=$(cat prev)\n';
  const ACTION_ARM = '  *)\n    git checkout "$PREV"\n    ;;\nesac\n';
  const LIE = {
    'a pattern list a|b) followed by *)': 'case "$RC" in\n  a|b)\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    'a longer list a|b|c) with the announcement on the pattern line': 'case "$RC" in\n  a|b|c) echo "rolled back" ;;\n' + ACTION_ARM,
    'quoted alternatives "fail"|\'x\')': 'case "$RC" in\n  "fail"|\'x\')\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    'a bracket pattern [a-z]*)': 'case "$RC" in\n  [a-z]*)\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    'arithmetic $(( 1 + 2 )) in the arm': 'case "$RC" in\n  fail)\n    n=$(( 1 + 2 ))\n    echo "rolled back $n"\n    ;;\n' + ACTION_ARM,
    'an arithmetic command (( n++ )) in the arm': 'case "$RC" in\n  fail)\n    (( n++ ))\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    'a here-document holding text that looks like commands and `;;`': 'case "$RC" in\n  fail)\n    cat <<EOF\ngit checkout main\nsystemctl restart app\n;;\nEOF\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    'a quoted here-document and <<-': 'case "$RC" in\n  fail)\n    cat <<-\'EOF\'\n\tgit checkout main\n\tEOF\n    echo "rolled back"\n    ;;\n' + ACTION_ARM,
    '`;;&` trailing the announce line': 'case "$RC" in\n  fail) echo "rolled back" ;;&\n' + ACTION_ARM,
    '`;;&` on its own line': 'case "$RC" in\n  fail)\n    echo "rolled back"\n    ;;&\n' + ACTION_ARM,
  };
  for (const [name, body] of Object.entries(LIE)) {
    test(`error: the action in the next arm does not credit it: ${name}`, async () => {
      const r = await scan({ 'deploy.sh': H + body });
      assert.strictEqual(r.lies.length, 1, name);
      assert.strictEqual(r.performed.length, 0, name);
    });
  }

  test('credited: the same shapes with the action in the announce arm itself', async () => {
    const same = [
      'case "$RC" in\n  a|b)\n    git checkout "$PREV"\n    echo "rolled back"\n    ;;\n  *)\n    echo fine\n    ;;\nesac\n',
      'case "$RC" in\n  "fail"|\'x\')\n    git checkout "$PREV"\n    echo "rolled back"\n    ;;\nesac\n',
      'case "$RC" in\n  fail)\n    n=$(( 1 + 2 ))\n    git checkout "$PREV"\n    echo "rolled back $n"\n    ;;\nesac\n',
      'case "$RC" in\n  fail)\n    cat <<EOF\ntext ;;\nEOF\n    git checkout "$PREV"\n    echo "rolled back"\n    ;;\nesac\n',
      'case "$RC" in\n  fail) git checkout "$PREV"; echo "rolled back" ;;&\n  *) echo fine ;;\nesac\n',
    ];
    for (const body of same) {
      const r = await scan({ 'deploy.sh': H + body });
      assert.deepStrictEqual(r.lies, [], body);
      assert.strictEqual(r.performed.length, 1, body);
    }
  });

  test('a here-document outside a case: its body is text, so `git checkout` in it is not an action', async () => {
    const body = H + 'if ! curl -f http://localhost/health; then\n  cat <<EOF\ngit checkout main\nEOF\n  echo "rolled back"\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('rollbackHonesty: more notifications are inert (and their look-alikes are actions)', () => {
  const inBranch = (cmd) => DEPLOY_HEAD + `if ! curl -fsS http://localhost:3000/health; then\n  ${cmd}\n  echo "rolled back"\nfi\n`;
  const NOTIFY = [
    'curl -X POST https://api.sendgrid.com/v3/mail/send -d "x"',
    'curl -X POST https://api.mailgun.net/v3/mg.example.com/messages -d "x"',
    'curl -X POST https://api.postmarkapp.com/email -d "x"',
    'curl -X POST https://api.resend.com/emails -d "x"',
    'curl -X POST https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json -d "x"',
    'curl -X POST https://chat.googleapis.com/v1/spaces/S/messages -d "x"',
    'curl -X POST https://team.mattermost.com/hooks/abc -d "x"',
    'curl -X PUT https://matrix.org/_matrix/client/r0/rooms/r/send/m.room.message/1 -d "x"',
    'aws sns publish --topic-arn arn:aws:sns:us-east-1:1:t --message x',
    'aws ses send-email --from a@b.c --to d@e.f',
    'aws sqs send-message --queue-url q --message-body x',
    'gcloud pubsub topics publish alerts --message x',
    'gh api repos/o/r/issues/1/comments -f body=x',
    'curl -X POST https://metrics.example.com/push -d "x"',
    'curl -X POST https://logs-prod.example.com/ingest -d "x"',
    'curl -X POST https://events.example.com/e -d "x"',
    'curl -X POST https://analytics.example.com/t -d "x"',
    'curl -X POST https://pushgateway.example.com/metrics/job/health -d "x"',
    'curl -X POST "$LOG_ENDPOINT" -d "x"',
    'curl -X POST "$METRICS_URL" -d "x"',
    'curl -X POST "$EVENTS_URL" -d "x"',
    'curl -X POST "$ANALYTICS_URL" -d "x"',
    'curl -X POST "$PUSHGATEWAY_URL" -d "x"',
  ];
  for (const cmd of NOTIFY) {
    test(`announce-only: ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.strictEqual(lies.length, 1, cmd);
      assert.strictEqual(performed.length, 0, cmd);
    });
  }

  const ACTIONS = [
    'curl -X POST "$BLOG_DEPLOY_URL"',
    'curl -X POST https://catalog.example.com/switch',
    'curl -X POST "$DEPLOY_HOOK"',
    'curl -X POST "$RENDER_HOOK"',
    'curl -X POST "$WEBHOOK_URL"',
    'curl -X POST https://api.example.com/event',
    'curl -X POST https://api.example.com/log',
    'curl -X POST https://api.example.com/metrics/reset',
    'aws deploy create-deployment --application-name a',
    'aws ecs update-service --cluster c --service s',
    'gcloud run deploy svc --image i',
    'gh api repos/o/r/actions/runs/1/rerun -X POST',
    'gh api repos/o/r/dispatches -f event_type=rollback',
  ];
  for (const cmd of ACTIONS) {
    test(`credited (an action): ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies, [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
    });
  }
});

describe('here-strings are not here-documents (<<< must not swallow the file)', () => {
  const FAIL = (inner) => DEPLOY_HEAD + `if ! curl -fsS http://localhost/health; then\n${inner}\nfi\n`;
  test('credited as before: `read x <<< "$y"` then the real rollback', async () => {
    const r = await scan({ 'deploy.sh': FAIL('  read x <<< "$y"\n  git checkout prev\n  systemctl restart app\n  echo "rolled back"') });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });
  test('announce-only error: `cat <<< "text"` then the echo', async () => {
    assert.strictEqual((await scan({ 'deploy.sh': FAIL('  cat <<< "text"\n  echo "rolled back"') })).lies.length, 1);
  });
  test('control: a real here-document still hides its body ("git checkout" inside it is text)', async () => {
    assert.strictEqual((await scan({ 'deploy.sh': FAIL('  cat <<EOF\ngit checkout prev\nEOF\n  echo "rolled back"') })).lies.length, 1);
  });
  test('after a here-string in the middle of a case arm the arms are still kept apart', async () => {
    const body = DEPLOY_HEAD + 'case "$RC" in\n  fail)\n    read x <<< "$y"\n    echo "rolled back"\n    ;;\n  *)\n    git checkout prev\n    ;;\nesac\n';
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('here-document handling is linear by construction (a counted bound, not a clock)', () => {
  const { splitCommands, hereDocLines } = require('../src/core/shell-commands');
  const SHAPES = {
    '4,000 unterminated here-docs': 'cat <<EOF\n'.repeat(4000),
    '16,000 unterminated here-docs': 'cat <<EOF\n'.repeat(16000),
    '16,000 here-strings': 'read x <<< "$y"\n'.repeat(16000),
    '16,000 terminated here-docs': 'cat <<EOF\nbody\nEOF\n'.repeat(16000),
    '16,000 quoted/stripped here-docs': "cat <<-'END'\n\tx\n\tEND\n".repeat(16000),
  };
  for (const [name, text] of Object.entries(SHAPES)) {
    test(`${name}: steps <= 4 x characters in the tokeniser and the line index`, () => {
      const a = { steps: 0 };
      splitCommands(text, { stats: a });
      assert(a.steps <= 4 * text.length, `tokeniser ${a.steps} > ${4 * text.length}`);
      const b = { steps: 0 };
      hereDocLines(text.split('\n'), b);
      assert(b.steps <= 4 * text.length, `line index ${b.steps} > ${4 * text.length}`);
    });
  }
  test('control: the counter really counts (a terminated body is counted, the here-string file opens no here-doc)', () => {
    const a = { steps: 0 };
    splitCommands('cat <<EOF\nbody\nEOF\n', { stats: a });
    assert(a.steps > 10);
    assert.strictEqual(hereDocLines('read x <<< "$y"\ngit checkout\n'.split('\n')).size, 0);
    assert.strictEqual(hereDocLines('cat <<EOF\nbody\nEOF\nafter'.split('\n')).size, 2);
  });
});

describe('rollbackHonesty: one-line arms and ifs inherit; success arms and closed ifs do not credit', () => {
  const H = '#!/bin/bash\nPREV=$(cat prev)\n';
  test('credited: a one-line inner arm after the outer arm acted', async () => {
    const body = H + 'case "$A" in\n  fail)\n    git checkout "$PREV"\n    case "$T" in\n      a) echo "rolled back" ;;\n    esac\n    ;;\nesac\n';
    const r = await scan({ 'deploy.sh': body });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });
  test('credited: a one-line if after the action, inside a failure if and inside a case arm', async () => {
    const inIf = H + 'if [ "$DEPLOY_FAILED" = 1 ]; then\n  git checkout "$PREV"\n  if [ -n "$T" ]; then echo "rolled back"; fi\nfi\n';
    const inArm = H + 'case "$A" in\n  fail)\n    git checkout "$PREV"\n    if [ -n "$T" ]; then echo "rolled back"; fi\n    ;;\nesac\n';
    for (const body of [inIf, inArm]) {
      const r = await scan({ 'deploy.sh': body });
      assert.deepStrictEqual(r.lies, [], body);
      assert.strictEqual(r.performed.length, 1, body);
    }
  });
  test('error: the same one-line shapes with the action AFTER them, or in a sibling arm', async () => {
    const after = H + 'if [ "$DEPLOY_FAILED" = 1 ]; then\n  if [ -n "$T" ]; then echo "rolled back"; fi\n  git checkout "$PREV"\nfi\n';
    const sibling = H + 'case "$A" in\n  fail)\n    case "$T" in\n      a) echo "rolled back" ;;\n    esac\n    ;;\n  other)\n    git checkout "$PREV"\n    ;;\nesac\n';
    assert.strictEqual((await scan({ 'deploy.sh': after })).lies.length, 1);
    assert.strictEqual((await scan({ 'deploy.sh': sibling })).lies.length, 1);
  });
  test('error: an enclosing SUCCESS arm (ok) action does not credit an inner failure echo; the same under a failure arm does', async () => {
    const mk = (arm) => H + `case "$A" in\n  ${arm})\n    git checkout "$PREV"\n    case "$B" in\n      x)\n        echo "rolled back"\n        ;;\n    esac\n    ;;\nesac\n`;
    for (const ok of ['ok', 'healthy', '0', 'ok|success']) assert.strictEqual((await scan({ 'deploy.sh': mk(ok) })).lies.length, 1, ok);
    for (const bad of ['fail', 'error|bad', '*']) assert.deepStrictEqual((await scan({ 'deploy.sh': mk(bad) })).lies, [], bad);
  });
  test('error: an action in an unrelated if that closed before the nested case does not credit; a direct action does', async () => {
    const closed = H + 'case "$A" in\n  fail)\n    if [ -z "$X" ]; then\n      git checkout "$PREV"\n    fi\n    case "$B" in\n      x)\n        echo "rolled back"\n        ;;\n    esac\n    ;;\nesac\n';
    const direct = H + 'case "$A" in\n  fail)\n    git checkout "$PREV"\n    case "$B" in\n      x)\n        echo "rolled back"\n        ;;\n    esac\n    ;;\nesac\n';
    assert.strictEqual((await scan({ 'deploy.sh': closed })).lies.length, 1);
    assert.deepStrictEqual((await scan({ 'deploy.sh': direct })).lies, []);
    const closedIf = H + 'if [ "$DEPLOY_FAILED" = 1 ]; then\n  if [ -z "$X" ]; then\n    git checkout "$PREV"\n  fi\n  if [ -n "$T" ]; then\n    echo "rolled back"\n  fi\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': closedIf })).lies.length, 1);
  });
});

describe('rollbackHonesty: whole-token telemetry hosts, more notification tools, deploy words win', () => {
  const inBranch = (cmd) => DEPLOY_HEAD + `if ! curl -fsS http://localhost:3000/health; then\n  ${cmd}\n  echo "rolled back"\nfi\n`;
  for (const cmd of ['curl -X POST "$CHANGELOG_URL"', 'curl -X POST "$DIALOG_HOOK"', 'curl -X POST https://blog.example.com/x', 'curl -X POST https://catalog.example.com/x', 'curl -X POST "$BLOG_URL"']) {
    test(`credited (whole token, not a substring): ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies, [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
    });
  }
  for (const cmd of [
    'curl -X POST http://mattermost:8065/hooks/abc -d x',
    'curl -X POST http://pushgateway:9091/metrics/job/health -d x',
    'curl -X POST https://push.statuscake.com/?PK=a -d x',
    'aws events put-events --entries file://e.json',
  ]) {
    test(`announce-only: ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.strictEqual(lies.length, 1, cmd);
      assert.strictEqual(performed.length, 0, cmd);
    });
  }
  for (const cmd of ['curl -X POST http://pushgateway:9091/metrics/job/deploy -d x', 'curl -X POST https://events.example.com/restore', 'curl -X POST https://metrics.example.com/revert', 'curl -X POST "$EVENTS_PROMOTE_URL"']) {
    test(`credited (a deploy-like word wins over a telemetry host): ${cmd}`, async () => {
      const { lies, performed } = await scan({ 'deploy.sh': inBranch(cmd) });
      assert.deepStrictEqual(lies, [], cmd);
      assert.strictEqual(performed.length, 1, cmd);
    });
  }
});

describe('rollbackHonesty: announce-without-action findings are capped per file, with the total stated', () => {
  test('100 lies in one file: 25 listed and ONE summary check, same severity, stating 75 more and 100 in all', async () => {
    const body = DEPLOY_HEAD + Array.from({ length: 100 }, () => '\necho "rolled back"\n').join('');
    const { r, lies } = await scan({ 'deploy.sh': body });
    const listed = r.checks.filter(c => !c.passed && c.name.startsWith('rollback:announces-without-action:'));
    const more = r.checks.filter(c => !c.passed && c.name.startsWith('rollback:announces-without-action-more:'));
    assert.strictEqual(listed.length, 25);
    assert.strictEqual(more.length, 1);
    assert.strictEqual(more[0].severity, 'error');
    assert.match(more[0].fix, /75 more announce-without-action lines in deploy\.sh \(100 in all/);
    assert(lies.length >= 25);
  });
  test('control: 25 or fewer lies produce no summary', async () => {
    const body = DEPLOY_HEAD + Array.from({ length: 25 }, () => '\necho "rolled back"\n').join('');
    const { r } = await scan({ 'deploy.sh': body });
    assert.strictEqual(r.checks.filter(c => c.name.startsWith('rollback:announces-without-action-more:')).length, 0);
    assert.strictEqual(r.checks.filter(c => c.name.startsWith('rollback:announces-without-action:')).length, 25);
  });
});

describe('rollbackHonesty: a swallowed state-changing command is an action, one line or many', () => {
  const FAIL = (inner) => DEPLOY_HEAD + `if ! curl -fsS http://localhost/health; then\n${inner}\nfi\n`;
  const swallowedChecks = (r) => r.r.checks.filter(c => c.name.startsWith('rollback:swallowed-failure'));
  const SWALLOW = ['git checkout prev || true', 'git checkout prev || :', 'git checkout prev 2>/dev/null || true', 'git checkout prev || echo "checkout failed"'];

  for (const act of SWALLOW) {
    test(`one-line and multi-line give the SAME warning and no error: ${act}`, async () => {
      const one = await scan({ 'deploy.sh': FAIL(`  ${act}; echo "rolled back successfully"`) });
      const multi = await scan({ 'deploy.sh': FAIL(`  ${act}\n  echo "rolled back successfully"`) });
      for (const r of [one, multi]) {
        assert.deepStrictEqual(r.lies, [], act);
        assert.strictEqual(swallowedChecks(r).length, 1, act);
        assert.strictEqual(swallowedChecks(r)[0].severity, 'warning');
      }
    });
  }

  test('without a success claim both forms are the same performed pass (a swallowed command is still an action)', async () => {
    const one = await scan({ 'deploy.sh': FAIL('  git checkout prev || true; echo "rolled back"') });
    const multi = await scan({ 'deploy.sh': FAIL('  git checkout prev || true\n  echo "rolled back"') });
    for (const r of [one, multi]) {
      assert.deepStrictEqual(r.lies, []);
      assert.strictEqual(r.performed.length, 1);
      assert.strictEqual(swallowedChecks(r).length, 0);
    }
    const semi = await scan({ 'deploy.sh': FAIL('  git checkout prev; true; echo "rolled back successfully"') });
    assert.strictEqual(swallowedChecks(semi).length, 1);
  });

  test('error: no action at all - `echo "trying" || true; echo "rolled back"` is still announce-only', async () => {
    const r = await scan({ 'deploy.sh': FAIL('  echo "trying" || true; echo "rolled back"') });
    assert.strictEqual(r.lies.length, 1);
    assert.strictEqual(swallowedChecks(r).length, 0);
  });

  test('credited with no warning: the failure is NOT swallowed (`|| exit 1`, `&& ... || echo "rollback failed"`)', async () => {
    for (const line of ['git checkout prev || exit 1; echo "rolled back successfully"', 'git checkout prev && echo "rolled back successfully" || echo "rollback failed"']) {
      const r = await scan({ 'deploy.sh': FAIL(`  ${line}`) });
      assert.deepStrictEqual(r.lies, [], line);
      assert.strictEqual(swallowedChecks(r).length, 0, line);
      assert.strictEqual(r.performed.length, 1, line);
    }
  });

  test('top level (no if): `git checkout prev || true; echo "rolled back successfully"` warns, not errors', async () => {
    const r = await scan({ 'deploy.sh': DEPLOY_HEAD + 'curl -f http://localhost/health || git checkout prev || true; echo "rolled back successfully"\n' });
    assert.deepStrictEqual(r.lies, []);
  });
});

describe('YAML block scalars: a here-document ends at its own block (shell text is dedented by the block)', () => {
  const wf = (steps) => `jobs:\n  deploy:\n    steps:\n${steps}`;
  const yamlScan = (steps) => scan({ '.github/workflows/deploy.yml': wf(steps) });

  test('credited: `ssh h <<EOS` with an indented terminator, then a real rollback in the same block (was none-found)', async () => {
    const r = await yamlScan([
      '      - name: Roll back', '        if: failure()', '        run: |',
      '          ssh h <<EOS', '            echo hi', '          EOS', '          git checkout prev', '          echo "rolled back"', '',
    ].join('\n'));
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });

  test('error: the announcement after a here-doc in a block with no action is found, with the FILE line number', async () => {
    const r = await yamlScan(['      - run: |', '          cat <<EOF', '          note', '          EOF', '          echo "rolled back"', ''].join('\n'));
    assert.strictEqual(r.lies.length, 1);
    assert.strictEqual(r.lies[0].line, 8);
  });

  test('a here-doc in step 1 does not hide step 2; an unterminated one hides only the rest of its own block', async () => {
    const steps = [
      '      - run: |', '          cat <<EOF', '          never closed', '          echo "rolled back"',
      '      - name: second', '        if: failure()', '        run: |', '          echo "rolled back"', '',
    ].join('\n');
    const r = await yamlScan(steps);
    assert.strictEqual(r.lies.length, 1, 'step 2 is still read; step 1 body is the here-doc');
    assert.strictEqual(r.lies[0].line, 11);
  });

  test('`cat <<EOF >> $GITHUB_ENV` followed by further lines, a `run: >` folded block and a `script:` list item', async () => {
    const env = await yamlScan(['      - run: |', '          cat <<EOF >> $GITHUB_ENV', '          A=1', '          EOF', '          echo "rolled back"', ''].join('\n'));
    assert.strictEqual(env.lies.length, 1);
    const folded = await yamlScan(['      - run: >', '          git checkout prev', ''].join('\n'));
    assert.deepStrictEqual(folded.lies, []);
    const list = await scan({ '.gitlab-ci.yml': 'rollback:\n  script:\n    - git checkout prev\n    - echo "rolled back"\n    - |\n      cat <<EOF\n      x\n      EOF\n' });
    assert.deepStrictEqual(list.lies, []);
  });

  test('control: a plain .sh file with an INDENTED terminator keeps the body going (bash needs an exact line)', async () => {
    const body = DEPLOY_HEAD + 'if ! curl -f http://localhost/health; then\n  cat <<EOF\nbody\n  EOF\n  git checkout prev\n  echo "rolled back"\nfi\n';
    const r = await scan({ 'deploy.sh': body });
    // Everything after the indented 'EOF' is still the here-document body (bash): neither the echo nor the checkout is a command.
    assert.deepStrictEqual([r.lies.length, r.performed.length], [0, 0]);
    const exact = await scan({ 'deploy.sh': body.replace('\n  EOF\n', '\nEOF\n') });
    assert.deepStrictEqual(exact.lies, [], 'control: with an exact terminator the rollback after it is read and credited');
    assert.strictEqual(exact.performed.length, 1);
    const tabbed = DEPLOY_HEAD + 'if ! curl -f http://localhost/health; then\n  cat <<-EOF\n\tbody\n\tEOF\n  git checkout prev\n  echo "rolled back"\nfi\n';
    assert.deepStrictEqual((await scan({ 'deploy.sh': tabbed })).lies, []);
  });

  test('step-count bound on a 990 KB workflow of such blocks', () => {
    const { shellView } = require('../src/core/shell-commands');
    const block = '      - run: |\n          cat <<EOF\n          never closed\n';
    const text = 'jobs:\n  a:\n    steps:\n' + block.repeat(Math.floor(990 * 1024 / block.length));
    const stats = { steps: 0 };
    shellView(text, true, { stats });
    assert(stats.steps <= 4 * text.length, `${stats.steps} > ${4 * text.length}`);
  });
});

describe('rollbackHonesty: a database restore after a failed deploy announces', () => {
  const INBRANCH = (msg) => DEPLOY_HEAD + `if ! curl -fsS http://localhost/health; then\n  echo "${msg}"\nfi\n`;
  for (const msg of ['restore complete', 'restored the database', 'restoring db from snapshot']) {
    test(`error: "${msg}" in a failure branch with no restore command`, async () => {
      assert.strictEqual((await scan({ 'deploy.sh': INBRANCH(msg) })).lies.length, 1, msg);
    });
  }

  test('quiet: the same words outside a failure branch, and the cache-layer look-alike inside one', async () => {
    assert.deepStrictEqual((await scan({ 'deploy.sh': DEPLOY_HEAD + '\necho "restore complete"\n' })).lies, []);
    assert.deepStrictEqual((await scan({ 'deploy.sh': INBRANCH('restored the previous cache layer') })).lies, []);
  });

  test('credited: pg_restore in the branch', async () => {
    const body = DEPLOY_HEAD + 'if ! curl -fsS http://localhost/health; then\n  pg_restore -d app backup.dump\n  echo "restore complete"\nfi\n';
    const r = await scan({ 'deploy.sh': body });
    assert.deepStrictEqual(r.lies, []);
    assert.strictEqual(r.performed.length, 1);
  });
});

describe('rollbackHonesty: cost is linear in the file, and a pathological file is NOT CHECKED', () => {
  const SIZE = 990 * 1024;
  const dirs = [];
  after(() => { for (const d of dirs) removeTempDir(d); });
  const timeIt = async (content) => ({ r: await scan({ 'deploy.sh': content }) });
  // Each shape is a builder of size n (growth, not milliseconds: tests/helpers/growth-guard.js); the large size is the old input.
  const SHAPES = {
    '20,000 announce lines': [(n) => 'echo "rolled back"\n'.repeat(n), 20000],
    '8,000 rollback functions': [(n) => 'rollback() {\n  echo "rolled back"\n}\n'.repeat(n), 8000],
    '4,000 nested unclosed ifs': [(n) => 'if true; then\n  echo "rolled back"\n'.repeat(n), 4000],
    'a 990 KB rollback() file': [(n) => `rollback() {\n${'  echo "rolled back"\n  git checkout "$PREV"\n'.repeat(Math.floor(n / 48))}}\n`, SIZE],
    'a 990 KB file of rollback() functions': [(n) => 'rollback() {\n echo "rolled back"\n}\n'.repeat(Math.floor(n / 36)), SIZE],
    'a 990 KB nested-if file': [(n) => 'if true; then\n echo "rolled back"\n'.repeat(Math.floor(n / 34)), SIZE],
    'one 990 KB logical line': [(n) => 'echo rolled back; '.repeat(Math.floor(n / 18)), SIZE],
  };
  for (const [name, [build, large]] of Object.entries(SHAPES)) {
    test(`${name}: scales linearly, no throw`, async () => {
      const content = build(large);
      assert(content.length < 1048576, `${name} must stay under the scan size ceiling (${content.length})`);
      let largeResult = null;
      const grew1 = await assertGrowsLinearly(assert, name, (n) => {
        const tmp = makeTempDir('gt-rules-rollback-lin-');
        dirs.push(tmp);
        fs.writeFileSync(path.join(tmp, 'deploy.sh'), n === large ? content : build(n));
        return async () => {
          const res = makeResult();
          await new RollbackHonesty().run(res, { projectRoot: tmp });
          if (n === large) largeResult = res;
        };
      }, { sizes: [Math.floor(large / 8), large], maxEscalation: 1, targetMs: 20 });
      const ms = grew1.tLarge;
      assert(ms < HANG_GUARD_MS, `${name}: ${ms} ms`); // no climb: a bigger file passes the 1 MiB scan ceiling and is skipped
      assert(largeResult && largeResult.checks.length > 0, 'the file was read: at least one check');
    });
  }

  test('nesting past the limit is NOT CHECKED, said by name, not scanned', async () => {
    const { r } = await timeIt('if true; then\n  echo "rolled back"\n'.repeat(1000));
    const nc = r.r.checks.find(c => c.notChecked === true && c.name.startsWith('rollback:not-checked:'));
    assert(nc, 'a not-checked check names the file');
    assert.match(nc.message, /deploy\.sh/);
  });

  test('the per-file visit budget is enforced: a lowered budget turns a judged file into NOT CHECKED', async () => {
    const tmp = makeTempDir('gt-rules-budget-');
    try {
      fs.writeFileSync(path.join(tmp, 'deploy.sh'), 'echo "rolled back"\n\n'.repeat(500));
      const run = async (budget) => {
        const r = makeResult();
        const m = new RollbackHonesty();
        if (budget !== undefined) m._workBudget = budget;
        await m.run(r, { projectRoot: tmp });
        return { r };
      };
      const small = await run(50);
      assert(small.r.checks.some(c => c.name === 'rollback:not-checked:deploy.sh' && c.notChecked === true), 'over the budget: not checked');
      assert(!small.r.checks.some(c => c.name.startsWith('rollback:announces-without-action')), 'and nothing is judged');
      assert(small.r.checks.length > 0, 'the lowered-budget run still reports');
      const full = await run();
      // control: the default budget judges all 500 (25 listed + one summary that states the total)
      assert.strictEqual(full.r.checks.filter(c => c.name.startsWith('rollback:announces-without-action:')).length, 25);
      assert.match(full.r.checks.find(c => c.name.startsWith('rollback:announces-without-action-more:')).fix, /500 in all/);
    } finally {
      removeTempDir(tmp);
    }
  });

  test('a command is judged in its own file and branch (memo is per command, not per text): the same `do_it` call in two files and two branches gets different verdicts', async () => {
    const call = (body) => DEPLOY_HEAD + `do_it() {\n  ${body}\n}\nif ! curl -fsS http://localhost/health; then\n  do_it\n  echo "rolled back"\nfi\n`;
    const r = await scan({ 'a/deploy.sh': call('git checkout "$PREV_SHA"'), 'b/deploy.sh': call('echo hi') });
    assert.deepStrictEqual(r.lies.map(c => c.file.replace(/^.*\/(\w)\/deploy\.sh$/, '$1')), ['b']);
    assert.strictEqual(r.performed.length, 1);
    // Same text twice in ONE file: a failure branch that already acted, then one that did not.
    const twice = DEPLOY_HEAD + 'if ! curl -f http://localhost/health; then\n  ./deploy.sh "$PREV_SHA"\n  echo "rolled back"\nfi\n\nif ! curl -f http://localhost/ready; then\n  echo "rolled back"\nfi\n';
    const t = await scan({ 'deploy.sh': twice });
    assert.strictEqual(t.lies.length, 1);
    assert.strictEqual(t.performed.length, 1);
  });

  test('a long branch is judged on its REAL extent: an action 400 lines before the announcement still counts; with none it is a lie', async () => {
    const filler = Array.from({ length: 400 }, (_, i) => `  echo "step ${i}"`).join('\n');
    const withAction = DEPLOY_HEAD + `if ! curl -f http://localhost/health; then\n  git checkout "$PREV_SHA"\n${filler}\n  echo "rolled back"\nfi\n`;
    const without = DEPLOY_HEAD + `if ! curl -f http://localhost/health; then\n${filler}\n  echo "rolled back"\nfi\n`;
    const a = await scan({ 'deploy.sh': withAction });
    assert.deepStrictEqual(a.lies, []);
    assert.strictEqual(a.performed.length, 1);
    assert.strictEqual((await scan({ 'deploy.sh': without })).lies.length, 1);
  });

  test('control: ordinary nesting well under the limit is judged', async () => {
    const body = 'if true; then\n  if true; then\n    echo "rolled back"\n  fi\nfi\n';
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('rollbackHonesty: test fixtures are not deploy scripts', () => {
  test('quiet: a *.test.js named deploy-* holding a lying rollback is skipped; the same text in deploy.sh fires', async () => {
    const body = DEPLOY_HEAD + 'curl -f http://localhost/health || echo "rolled back"\n';
    assert.strictEqual((await scan({ 'tests/deploy-rollback.test.js': body, 'deploy.sh': DEPLOY_HEAD })).lies.length, 0);
    assert.strictEqual((await scan({ 'deploy.sh': body })).lies.length, 1);
  });
});

describe('rollbackHonesty: no deploy script is NOT APPLICABLE; an unexamined script is NOT CHECKED', () => {
  test('no deploy script: the passing info check marked notApplicable (shape of origin/fix/not-checked-one-definition)', async () => {
    const { notChecked, r } = await scan({ 'src/index.js': 'module.exports = {};\n' });
    const c = r.checks.find(c => c.name === 'rollback-no-deploy-scripts');
    assert(c && c.passed && c.notApplicable === true && c.severity === 'info');
    assert.strictEqual(c.message, 'No deploy scripts found — nothing to validate');
    assert.strictEqual(notChecked, false);
  });

  test('quiet: a deploy script with no rollback branch is a counted pass', async () => {
    const { notChecked, r } = await scan({ 'deploy.sh': DEPLOY_HEAD });
    assert.strictEqual(notChecked, false);
    assert(r.checks.some(c => c.name === 'rollback-none-found' && c.passed));
  });

  test('a file that could not be examined is NOT CHECKED and gets NO "none found" pass; the summary counts both', async () => {
    const deep = 'if true; then\n  echo "rolled back"\n'.repeat(1000);
    const { r } = await scan({ 'deploy.sh': deep, 'ok/deploy.sh': DEPLOY_HEAD });
    assert(!r.checks.some(c => c.name === 'rollback-none-found'), 'no none-found for a run that skipped a file');
    const s = r.checks.find(c => c.name === 'rollback-not-examined');
    assert(s && s.notChecked === true && s.passed === true);
    assert.match(s.message, /1 of 2 deploy script\(s\) examined, 1 not examined: deploy\.sh/);
    const f = r.checks.find(c => c.name === 'rollback:not-checked:deploy.sh');
    assert(f && f.notChecked === true);
  });

  test('control: when every file was examined the none-found pass is back', async () => {
    const { r } = await scan({ 'deploy.sh': DEPLOY_HEAD, 'ok/deploy.sh': DEPLOY_HEAD });
    assert(r.checks.some(c => c.name === 'rollback-none-found'));
    assert(!r.checks.some(c => c.name === 'rollback-not-examined'));
  });
});
