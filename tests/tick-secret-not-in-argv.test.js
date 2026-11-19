'use strict';

// scripts/deploy/tick.sh must never put CRON_SECRET in curl's arguments:
// arguments are readable by every local user (`ps`, /proc/<pid>/cmdline).
// A read-only `ps` on gatetest-1 on 2026-11-15 showed the secret this way.
// The real script runs with a stub `curl` first on PATH that records its
// argv and its stdin, so the test judges what curl actually received.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'deploy', 'tick.sh');
const SECRET = 'fixture-cron-secret-not-real-0123456789';

function run(curlBody) {
  const dir = makeTempDir('tick-argv-');
  fs.mkdirSync(path.join(dir, 'website'));
  fs.writeFileSync(path.join(dir, 'website', '.env.local'), `OTHER=x\nCRON_SECRET="${SECRET}"\n`);
  fs.mkdirSync(path.join(dir, 'bin'));
  const curl = path.join(dir, 'bin', 'curl');
  fs.writeFileSync(curl, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$@" > "${dir}/argv"`,
    // Read stdin only when curl was told to (-K -), as real curl does.
    `case " $* " in *" -K - "*) cat > "${dir}/stdin" ;; esac`,
    'out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done',
    curlBody.replace('$OUT', '"$out"'),
  ].join('\n') + '\n');
  fs.chmodSync(curl, 0o755);
  const r = spawnSync('bash', [SCRIPT, '/api/scan/worker/tick'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GATETEST_APP_DIR: dir, GATETEST_TICK_BASE: 'http://127.0.0.1:9' },
  });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { r, argv: read('argv'), stdin: read('stdin') };
}

describe('tick.sh — the cron secret reaches curl on stdin, never in its arguments', () => {
  it('NEGATIVE: the secret is not in curl\'s argv', () => {
    const { r, argv } = run('echo \'{"ok":true}\' > $OUT; printf 200');
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(argv.length > 0, 'the stub curl ran');
    assert.ok(!argv.includes(SECRET), `secret found in argv:\n${argv}`);
    assert.ok(!/Authorization/i.test(argv), 'no Authorization header in argv');
  });

  it('POSITIVE: curl still receives the bearer header (on stdin, as a -K config line)', () => {
    const { stdin, argv } = run('echo \'{"ok":true}\' > $OUT; printf 200');
    assert.match(argv, /^-K$/m);
    assert.strictEqual(stdin, `header = "Authorization: Bearer ${SECRET}"\n`);
  });

  it('a 200 with ok:false still fails the tick', () => {
    const { r } = run('echo \'{"ok":false,"error":"x"}\' > $OUT; printf 200');
    assert.strictEqual(r.status, 1);
  });
});
