'use strict';

// bash-safety precision, measured on a large repo's scripts (2026-10-31): 29
// of 30 blocking findings were housekeeping. Each idiom has a quiet case and
// the neighbouring case that must keep blocking.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');

async function blockingOf(script, header = 'set -euo pipefail\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-house-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/x.sh'), `#!/usr/bin/env bash\n${header}${script}\n`);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.name.split(':').slice(0, 2).join(':'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function warningsOf(script, header = 'set -euo pipefail\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-house-w-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/x.sh'), `#!/usr/bin/env bash\n${header}${script}\n`);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'warning').map((c) => c.name.split(':').slice(0, 2).join(':'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('bash-safety — housekeeping commands are not hidden failures', () => {
  for (const line of [
    '[ -n "${PID:-}" ] && kill "$PID" 2>/dev/null || true',
    'rm -f "$errlog" 2>/dev/null || true',
    'docker image rm "$IMG:$old" >/dev/null 2>&1 || true',
    'docker network rm net1 >/dev/null 2>&1 || true',
    'docker volume rm vol1 >/dev/null 2>&1 || true',
    'wait "$PID" || true',
    'wait || true',
    'n=$(grep -c "^ok" "$f" || true)',
    'printf \'%s\\n\' "$svcs" | grep . | tr \'\\n\' \' \' || true',
    'for t in $(docker images "$IMG" --format "{{.Tag}}" 2>/dev/null || true); do echo "$t"; done',
    '"$(cat "$d/bin")/pg_ctl" -D "$d/data" -m fast -w -t 30 stop </dev/null >/dev/null 2>&1 || true',
    '[ "$(curl -s "http://127.0.0.1:$PORT/" || true)" = "hello" ] && break',
    'printf \'pass %s\\n\' "$f" >>"$RESULTS" 2>/dev/null || true',
  ]) {
    it(`QUIET: ${line}`, async () => {
      assert.deepEqual(await blockingOf(line), []);
    });
  }

  it('QUIET: any command inside a trap handler function', async () => {
    const script = 'cleanup() {\n  kill "$PID" 2>/dev/null || true\n  umount "$MNT" 2>/dev/null || true\n  docker stop web || true\n  rm -f "$TMPDIR/lock" || true\n}\ntrap cleanup EXIT\n';
    assert.deepEqual(await blockingOf(script), []);
  });
  it('QUIET: a teardown command inside an inline trap', async () => {
    assert.deepEqual(await blockingOf('trap \'umount "$MNT" || true\' EXIT'), []);
  });
  it('FIRES: real work inside a trap handler keeps its severity', async () => {
    const script = 'cleanup() {\n  deploy_prod --rollback || true\n  pg_dump "$DB" > "$OUT" 2>/dev/null || true\n}\ntrap cleanup EXIT\n';
    assert.deepEqual(await blockingOf(script), ['bash-safety:pipe-true', 'bash-safety:devnull-swallow']);
  });
  it('rm -f in a trap: temp path is housekeeping, a non-temp path is a stated warning (not an error either way)', async () => {
    assert.deepEqual(await blockingOf('t=$(mktemp)\ncleanup() {\n  rm -f "$t" || true\n  rm -f /etc/app/state || true\n}\ntrap cleanup EXIT\n'), []);
  });
  it('FIRES: the same teardown-looking commands outside a trap are judged on their own', async () => {
    assert.deepEqual(await blockingOf('deploy_prod --rollback || true\n'), ['bash-safety:pipe-true']);
  });

  it('FIRES: a grep in the middle of a pipeline does not excuse the work upstream', async () => {
    assert.deepEqual(await blockingOf('migrate_database | grep -v noise | sort 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: a grep upstream of a command that does work', async () => {
    assert.deepEqual(await blockingOf('grep -q x f | deploy_prod 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: a recursive remove of a computed path is not `rm -f` housekeeping', async () => {
    // GT-F.263: warning-grade (it is not build/test/deploy/copy work), but still reported.
    assert.deepEqual(await blockingOf('rm -rf "$DIR" 2>/dev/null || true'), []);
    assert.deepEqual(await warningsOf('rm -rf "$DIR" 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: curl whose output feeds a later variable, output not read as a result', async () => {
    assert.deepEqual(await blockingOf('curl -fsS "$URL/status" 2>/dev/null || true'), []);
    assert.deepEqual(await warningsOf('curl -fsS "$URL/status" 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: a build piped to tee is not a grep filter', async () => {
    assert.deepEqual(await blockingOf('make build 2>&1 | tee build.log || true'), ['bash-safety:pipe-true']);
  });
  it('FIRES: a build run through a grep-free pipeline, a bare deploy, and a comparison that is not on this line', async () => {
    assert.deepEqual(await blockingOf('./deploy.sh || true'), ['bash-safety:pipe-true']);
    assert.deepEqual(await blockingOf('out=$(curl -s "$URL" || true)\necho done'), ['bash-safety:pipe-true']);
  });
});

describe('bash-safety — set +e: every command in the region is handled by its own line', () => {
  const SET_E = ['bash-safety:set-e-disabled'];
  it('QUIET: `$?` on the line after the command', async () => {
    assert.deepEqual(await blockingOf('set +e\nrun_it\nrc=$?\n[ "$rc" = 0 ] || exit 1', ''), []);
  });
  it('QUIET: `|| { ...; }` handles each error', async () => {
    assert.deepEqual(await blockingOf('set +e\nprepare_env || { echo "prepare failed" >&2; exit 1; }\n', ''), []);
  });
  it('QUIET: `|| exit` on the command itself', async () => {
    assert.deepEqual(await blockingOf('set +e\nprepare_env || exit 3\n', ''), []);
  });
  it('QUIET: `if ! cmd; then` handles each error', async () => {
    assert.deepEqual(await blockingOf('set +e\nif ! prepare_env; then echo bad >&2; exit 1; fi\n', ''), []);
  });
  it('QUIET: a region where every command is individually handled', async () => {
    assert.deepEqual(await blockingOf('set +e\nH="${HOME:-}"\nstep_a || { echo a >&2; exit 1; }\nif ! step_b; then exit 2; fi\nstep_c\nrc=$?\nset -e\n', ''), []);
  });
  it('QUIET: PIPESTATUS captured after an if/else of pipelines', async () => {
    assert.deepEqual(await blockingOf('set +e\nif [ "$MODE" = a ]; then\n  build_a | tee "$LOG"\nelse\n  build_b | tee "$LOG"\nfi\nRC=("${PIPESTATUS[@]}")\nset -e\n', ''), []);
  });
  it('QUIET: errexit restored before any command runs', async () => {
    assert.deepEqual(await blockingOf('set +e\nset -e\nstep_a\n', ''), []);
  });
  it('FIRES: a bare command between set +e and set -e drops its status', async () => {
    assert.deepEqual(await blockingOf('set +e\nstep_a\nset -e\n', ''), SET_E);
  });
  it('FIRES: an unrelated `$?` far below does not handle the command', async () => {
    const filler = Array.from({ length: 30 }, (_, i) => `echo step${i}`).join('\n');
    assert.deepEqual(await blockingOf(`set +e\nrun_it\nrun_other\n${filler}\nother\nrc=$?\n`, ''), SET_E);
  });
  it('FIRES: an unrelated later `|| {` does not handle an earlier command', async () => {
    assert.deepEqual(await blockingOf('set +e\nrun_it\nother || { echo x; exit 1; }\n', ''), SET_E);
  });
  it('FIRES: an unrelated later `if !` does not handle an earlier command', async () => {
    assert.deepEqual(await blockingOf('set +e\nrun_it\nif ! other; then exit 1; fi\n', ''), SET_E);
  });
  it('FIRES: set +e with nothing that looks at an exit status after it', async () => {
    assert.deepEqual(await blockingOf('set +e\nprepare_env\nrun_it\n', ''), ['bash-safety:set-e-disabled']);
  });
});
