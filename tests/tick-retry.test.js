'use strict';

// scripts/deploy/tick.sh retries across a short web restart (audit A9, 2026-11-30: gatetest-tick
// failed three times when the web unit restarted). Bounded, then one clear failure. Control: a
// final answer (401, ok:false) is never retried, because retrying would hide a bad secret.
// A stub `curl` first on PATH answers from a script of codes and counts its calls.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'deploy', 'tick.sh');

/** @param {string[]} codes the HTTP code per call, the last one repeats; body is the same for all */
function run(codes, body = '{"ok":true}', extraEnv = {}) {
  const dir = makeTempDir('tick-retry-');
  fs.mkdirSync(path.join(dir, 'website'));
  fs.writeFileSync(path.join(dir, 'website', '.env.local'), 'CRON_SECRET="fixture-secret"\n');
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'codes'), codes.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'bin', 'curl'), [
    '#!/usr/bin/env bash',
    'cat > /dev/null',
    'out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done',
    `n=$(( $(cat "${dir}/count" 2>/dev/null || echo 0) + 1 )); echo $n > "${dir}/count"`,
    `code=$(sed -n "\${n}p" "${dir}/codes"); [ -z "$code" ] && code=$(tail -n1 "${dir}/codes")`,
    `printf '%s' '${body}' > "$out"`,
    'printf "%s" "$code"',
    '[ "$code" = 000 ] && exit ${STUB_CURL_EXIT:-7}',
    'exit 0',
  ].join('\n') + '\n', { mode: 0o755 });
  const r = spawnSync('bash', [SCRIPT, '/api/scan/worker/tick'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GATETEST_APP_DIR: dir, GATETEST_TICK_BASE: 'http://127.0.0.1:9', GATETEST_TICK_BACKOFF: '0', ...extraEnv },
  });
  const countFile = path.join(dir, 'count');
  return { r, calls: fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0 };
}

describe('tick.sh retries across a web restart', () => {
  it('refused connections then a 200: succeeds on the third call', () => {
    const { r, calls } = run(['000', '000', '200']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(calls, 3);
    assert.match(r.stdout, /HTTP 200/);
  });
  it('502/503/504 from the front door are retried too', () => {
    const { r, calls } = run(['502', '503', '504', '200']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(calls, 4);
  });
  it('a web that never comes back fails after the bound, with a clear message', () => {
    const { r, calls } = run(['000'], '', { GATETEST_TICK_ATTEMPTS: '4' });
    assert.strictEqual(r.status, 1);
    assert.strictEqual(calls, 4);
    assert.match(r.stderr, /web not reachable after 4 attempts/);
  });
  for (const [exit, what] of [['28', 'timeout: the scan may still be running'], ['52', 'empty reply: the request was accepted']]) {
    it(`CONTROL: curl exit ${exit} (${what}) is final, one call`, () => {
      const { r, calls } = run(['000', '200'], '{"ok":true}', { STUB_CURL_EXIT: exit });
      assert.strictEqual(r.status, 1);
      assert.strictEqual(calls, 1);
      assert.match(r.stderr, new RegExp(`curl exit ${exit}`));
    });
  }
  it('CONTROL: a 401 is final, one call, no retry', () => {
    const { r, calls } = run(['401']);
    assert.strictEqual(r.status, 1);
    assert.strictEqual(calls, 1);
  });
  it('CONTROL: 200 with ok:false is final and still fails', () => {
    const { r, calls } = run(['200'], '{"ok":false,"error":"x"}');
    assert.strictEqual(r.status, 1);
    assert.strictEqual(calls, 1);
    assert.match(r.stderr, /ok:false/);
  });
  it('CONTROL: a healthy first answer is one call', () => {
    const { r, calls } = run(['200']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(calls, 1);
  });
});
