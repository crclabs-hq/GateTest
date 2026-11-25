'use strict';

// GT-F.263 holdout 3 (wp-graphql, go-gitea, caddy, 2026-11-25): each QUIET row is the real
// line from an unseen repo, each FIRES row is the nearest real defect the exemption could hide.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');

async function findings(body, rel = 'scripts/x.sh') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-h3-'));
  try {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && !/devnull-only/.test(c.name)).map((c) => `${c.name.split(':').slice(1, 2)[0]}/${c.severity}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const sh = (s) => `#!/usr/bin/env bash\nset -euo pipefail\n${s}\n`;

describe('bash-safety holdout 3: pipe-true', () => {
  it('QUIET: optional tool probe (go-gitea contrib/upgrade.sh:134)', async () => {
    assert.deepEqual(await findings(sh('command -v restorecon &>/dev/null && restorecon -v "$giteabin" || true')), []);
  });
  it('FIRES: the same shape around a deploy keeps blocking', async () => {
    assert.deepEqual(await findings(sh('command -v rsync &>/dev/null && deploy_prod || true')), ['pipe-true/error']);
  });
  it('QUIET: a log dump to stderr on a path that exits 1 (go-gitea tools/test-e2e.sh:38)', async () => {
    assert.deepEqual(await findings(sh('wait_for() {\n  "$RT" logs "$NAME" >&2 || true\n  return 1\n}')), []);
    assert.deepEqual(await findings(sh('if ! kill -0 "$P" 2>/dev/null; then\n  cat "$W/server.log" 2>/dev/null >&2 || true\n  exit 1\nfi')), []);
  });
  it('FIRES: the same dump when the script goes on afterwards', async () => {
    assert.deepEqual(await findings(sh('"$RT" logs "$NAME" >&2 || true\necho continuing')), ['pipe-true/error']);
  });
  it('QUIET: kill $(cat pid) is teardown, not an error (wp-graphql website-e2e-tests.yml:154)', async () => {
    const f = await findings(sh('kill $(cat /tmp/nextjs.pid) || true'));
    assert.ok(!f.includes('pipe-true/error'), f.join());
  });
  it('FIRES: an argument substitution does not hide the real command', async () => {
    assert.deepEqual(await findings(sh('deploy_prod $(cat /tmp/target) || true')), ['pipe-true/error']);
  });
  const HELPER = 'FAILED=0\nlog_error() {\n  echo "x"\n  FAILED=$((FAILED + 1))\n}\nrun_test() {\n  if ! curl -fsS "$URL"; then\n    log_error "bad"\n    return 1\n  fi\n}\n';
  it('QUIET: a helper that counts its failures, with an exit on the counter (wp-graphql bin/smoke-test.sh:147)', async () => {
    assert.deepEqual(await findings(sh(`${HELPER}run_test "q" \\\n  '"data"' || true\nif [ $FAILED -gt 0 ]; then exit 1; fi`)), []);
  });
  it('FIRES: the same helper when nothing counts or exits on a counter', async () => {
    const noCount = 'run_test() {\n  curl -fsS "$URL" > /dev/null\n}\n';
    assert.deepEqual(await findings(sh(`${noCount}run_test "q" \\\n  '"data"' || true`)), ['pipe-true/error']);
  });
  it('QUIET: a plain cleanup function body, FIRES on a build inside it', async () => {
    assert.deepEqual(await findings(sh('cleanup() {\n  rm -f "$X" || true\n  helper_stop || true\n}')), []);
    assert.deepEqual(await findings(sh('cleanup() {\n  make build || true\n}')), ['pipe-true/error']);
  });
});

describe('bash-safety holdout 3: devnull-swallow is warning-grade', () => {
  it('QUIET: wp plugin deactivate / uninstall / delete teardown (wp-graphql bin/setup-wp-env.sh:57,66)', async () => {
    assert.deepEqual(await findings(sh('npm run wp-env run "$ENV" -- wp plugin deactivate wp-graphql-ide 2>/dev/null || true')), []);
    assert.deepEqual(await findings(sh('npm run wp-env run "$ENV" -- wp post delete 1 --force 2>/dev/null || true')), []);
  });
  it('QUIET: the wp-env container name tests-cli is not a test run (install-acf.sh:321)', async () => {
    assert.deepEqual(await findings(sh('npm run --prefix ../.. wp-env run tests-cli -- wp plugin deactivate acf-extended --allow-root 2>/dev/null || true')), []);
    assert.deepEqual(await findings(sh('npm run wp-env run tests-cli -- wp plugin activate x 2>/dev/null || true')), ['devnull-swallow/warning']);
  });
  it('WARNING, not an error: wp plugin activate (bin/setup-wp-env.sh:20)', async () => {
    assert.deepEqual(await findings(sh('npm run wp-env run "$ENV" -- wp plugin activate wp-graphql 2>/dev/null || true')), ['devnull-swallow/warning']);
  });
  it('FIRES as an error: install, copy and deploy work', async () => {
    assert.deepEqual(await findings(sh('npm run wp-env run "$ENV" -- wp plugin install acf 2>/dev/null || true')), ['devnull-swallow/error']);
    assert.deepEqual(await findings(sh('cp a b 2>/dev/null || true')), ['devnull-swallow/error']);
  });
  it('FIRES: deactivate and install on one line is not teardown', async () => {
    assert.deepEqual(await findings(sh('wp plugin deactivate a && wp plugin install b 2>/dev/null || true')), ['devnull-swallow/error']);
  });
});

describe('bash-safety holdout 3: set +e', () => {
  const caddy = (tail) => `jobs:\n  t:\n    steps:\n      - name: Run Tests\n        run: |\n          set +e\n          rsync -a . "$H":/x\n          ssh "$H" bash <<EOF\n          go test ./...\n          EOF\n          test_result=$?\n${tail}`;
  it('QUIET: the captured status is re-raised (caddy ci.yml:176)', async () => {
    assert.deepEqual(await findings(caddy('          exit $test_result\n'), '.github/workflows/ci.yml'), []);
  });
  it('FIRES: the same capture that is never re-raised', async () => {
    assert.deepEqual(await findings(caddy('          echo done\n'), '.github/workflows/ci.yml'), ['set-e-disabled/error']);
  });
  it('QUIET: a comment above declares the loop best-effort (wp-graphql cleanup-pr-caches.yml:49)', async () => {
    const y = (c) => `jobs:\n  t:\n    steps:\n      - name: C\n        run: |\n${c}          set +e\n          for k in $keys; do\n            gh cache delete "$k"\n          done\n`;
    assert.deepEqual(await findings(y('          # Best-effort: do not abort if one delete fails.\n'), '.github/workflows/c.yml'), []);
    assert.deepEqual(await findings(y(''), '.github/workflows/c.yml'), ['set-e-disabled/error']);
  });
});

describe('bash-safety holdout 3 review: exemptions that must not hide real work', () => {
  const fires = {
    'optional tool then docker build': 'command -v docker >/dev/null && docker build . || true',
    'optional tool then pytest': 'which pytest && pytest || true',
    'optional tool chained into npm test': 'command -v foo && foo && npm test || true',
    'psql in a cleanup function': 'cleanup() {\n  psql -c "DROP TABLE users" || true\n}',
    'npm ci in a cleanup function': 'cleanup() {\n  npm ci || true\n}',
    'helm upgrade in teardown': 'teardown() {\n  helm upgrade app ./chart || true\n}',
    'curl -X POST in cleanup': 'cleanup() {\n  curl -X POST https://api/release || true\n}',
    'git commit in cleanup': 'cleanup() {\n  git commit -m x || true\n}',
    'aws s3 sync in cleanup': 'cleanup() {\n  aws s3 sync dist s3://prod || true\n}',
    'docker run in cleanup': 'cleanup() {\n  docker run img || true\n}',
    'ansible-playbook in cleanup': 'cleanup() {\n  ansible-playbook site.yml || true\n}',
  };
  for (const [label, src] of Object.entries(fires)) {
    it(`FIRES: ${label}`, async () => {
      assert.deepEqual(await findings(sh(src)), ['pipe-true/error']);
    });
  }
  for (const cmd of ['psql -f schema.sql', 'mysql < dump.sql', 'dropdb prod', 'npm ci', 'helm install a ./c', 'ansible-playbook s.yml', 'aws s3 sync . s3://b', 'git merge x', 'git rebase main', 'git commit -m x', 'docker run img', 'curl -X DELETE https://a/b']) {
    it(`FIRES: ${cmd} 2>/dev/null || true stays an error`, async () => {
      assert.deepEqual(await findings(sh(`${cmd} 2>/dev/null || true`)), ['devnull-swallow/error']);
    });
  }
  it('QUIET: a single optional tool with plain arguments', async () => {
    assert.deepEqual(await findings(sh('command -v jq >/dev/null && jq . x.json || true')), []);
  });
});
