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
    const script = 'cleanup() {\n  ./teardown-vm.sh "$VM" || true\n  mv "$a" "$b" 2>/dev/null || true\n}\ntrap cleanup EXIT\n';
    assert.deepEqual(await blockingOf(script), []);
  });
  it('QUIET: a command inside an inline trap', async () => {
    assert.deepEqual(await blockingOf('trap \'./teardown-vm.sh || true\' EXIT'), []);
  });
  it('FIRES: the same command outside any trap handler', async () => {
    assert.deepEqual(await blockingOf('./teardown-vm.sh "$VM" || true\nmv "$a" "$b" 2>/dev/null || true\n'), ['bash-safety:pipe-true', 'bash-safety:devnull-swallow']);
  });

  it('FIRES: a recursive remove of a computed path is not `rm -f` housekeeping', async () => {
    assert.deepEqual(await blockingOf('rm -rf "$DIR" 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: curl whose output feeds a later variable, output not read as a result', async () => {
    assert.deepEqual(await blockingOf('curl -fsS "$URL/status" 2>/dev/null || true'), ['bash-safety:devnull-swallow']);
  });
  it('FIRES: a build piped to tee is not a grep filter', async () => {
    assert.deepEqual(await blockingOf('make build 2>&1 | tee build.log || true'), ['bash-safety:pipe-true']);
  });
  it('FIRES: a build run through a grep-free pipeline, a bare deploy, and a comparison that is not on this line', async () => {
    assert.deepEqual(await blockingOf('./deploy.sh || true'), ['bash-safety:pipe-true']);
    assert.deepEqual(await blockingOf('out=$(curl -s "$URL" || true)\necho done'), ['bash-safety:pipe-true']);
  });
});

describe('bash-safety — set +e with explicit handling after it', () => {
  it('QUIET: `$?` is checked well past sixty lines later', async () => {
    const filler = Array.from({ length: 80 }, (_, i) => `echo step${i}`).join('\n');
    assert.deepEqual(await blockingOf(`set +e\nrun_it\n${filler}\nrc=$?\n[ "$rc" = 0 ] || exit 1`, ''), []);
  });
  it('QUIET: `|| { ...; }` handles each error', async () => {
    assert.deepEqual(await blockingOf('set +e\nprepare_env || { echo "prepare failed" >&2; exit 1; }\n', ''), []);
  });
  it('QUIET: `if ! cmd; then` handles each error', async () => {
    assert.deepEqual(await blockingOf('set +e\nif ! prepare_env; then echo bad >&2; exit 1; fi\n', ''), []);
  });
  it('FIRES: set +e with nothing that looks at an exit status after it', async () => {
    assert.deepEqual(await blockingOf('set +e\nprepare_env\nrun_it\n', ''), ['bash-safety:set-e-disabled']);
  });
});
