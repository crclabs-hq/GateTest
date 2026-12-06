'use strict';

// Regression + control-pair test for scripts/deploy/tick.sh per-invocation temp file isolation.
// Previously tick.sh hardcoded /tmp/gatetest-tick-body, letting concurrent invocations clobber
// each other's response body (masking ok:false as ok:true) and creating a CWE-377 race.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'deploy', 'tick.sh');
const SHARED_PATH = '/tmp/gatetest-tick-body';

function makeCurlStub() {
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'cat > /dev/null',
    'out=""',
    'while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done',
    'printf "%s" "$out" > "$STUB_OUT_RECORD"',
    'wait_for() { local f="$1" i=0; while [ ! -e "$f" ] && [ "$i" -lt 80 ]; do sleep 0.025; i=$((i + 1)); done; }',
    '[ -n "${STUB_WAIT_BEFORE_WRITE:-}" ] && wait_for "$STUB_WAIT_BEFORE_WRITE"',
    'printf "%s" "${STUB_BODY:-}" > "$out"',
    '[ -n "${STUB_TOUCH_AFTER_WRITE:-}" ] && : > "$STUB_TOUCH_AFTER_WRITE"',
    '[ -n "${STUB_WAIT_AFTER_WRITE:-}" ] && wait_for "$STUB_WAIT_AFTER_WRITE"',
    'printf "%s" "${STUB_CODE:-200}"',
    'exit "${STUB_EXIT:-0}"',
  ].join('\n') + '\n';
}

function setupFixture() {
  const dir = makeTempDir('tick-body-iso-');
  const tickTmp = path.join(dir, 'tmp with spaces');
  fs.mkdirSync(path.join(dir, 'website'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(tickTmp);
  fs.writeFileSync(path.join(dir, 'website', '.env.local'), 'CRON_SECRET="fixture-secret"\n');
  fs.writeFileSync(path.join(dir, 'bin', 'curl'), makeCurlStub(), { mode: 0o755 });
  return { dir, tickTmp };
}

function runTick(dir, tickTmp, endpoint, stubEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT, endpoint], {
      env: {
        ...process.env,
        PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
        GATETEST_APP_DIR: dir,
        GATETEST_TICK_BASE: 'http://127.0.0.1:9',
        GATETEST_TICK_BACKOFF: '0',
        TMPDIR: tickTmp,
        ...stubEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('tick.sh — per-invocation mktemp isolates concurrent bodies and cleans up', () => {
  it('POSITIVE: concurrent ok:false and ok:true ticks never clobber each other across parallel rounds', async () => {
    const { dir, tickTmp } = setupFixture();
    const seenPaths = [];

    for (let round = 0; round < 5; round++) {
      const aWrote = path.join(dir, `a-wrote-${round}`);
      const bWrote = path.join(dir, `b-wrote-${round}`);
      const aOutRec = path.join(dir, `a-out-${round}`);
      const bOutRec = path.join(dir, `b-out-${round}`);

      // Interleave deterministically: A writes ok:false, B writes ok:true while A is still
      // in flight, B finishes, then A finishes and reads its own body file.
      const [resFail, resOk] = await Promise.all([
        runTick(dir, tickTmp, '/api/scan/worker/tick', {
          STUB_BODY: '{"ok":false,"error":"x"}',
          STUB_OUT_RECORD: aOutRec,
          STUB_TOUCH_AFTER_WRITE: aWrote,
          STUB_WAIT_AFTER_WRITE: bWrote,
        }),
        runTick(dir, tickTmp, '/api/watches/tick', {
          STUB_BODY: '{"ok":true}',
          STUB_OUT_RECORD: bOutRec,
          STUB_WAIT_BEFORE_WRITE: aWrote,
          STUB_TOUCH_AFTER_WRITE: bWrote,
        }),
      ]);

      assert.strictEqual(resFail.code, 1, `round ${round} ok:false tick must exit 1: ${resFail.stdout} ${resFail.stderr}`);
      assert.match(resFail.stderr, /ok:false/, `round ${round} ok:false stderr missing marker`);
      assert.strictEqual(resOk.code, 0, `round ${round} ok:true tick must exit 0: ${resOk.stdout} ${resOk.stderr}`);
      assert.match(resOk.stdout, /"ok":true/, `round ${round} ok:true stdout missing body`);

      const aPath = fs.readFileSync(aOutRec, 'utf8');
      const bPath = fs.readFileSync(bOutRec, 'utf8');
      assert.notStrictEqual(aPath, bPath, `round ${round}: concurrent ticks shared -o path ${aPath}`);
      for (const p of [aPath, bPath]) {
        assert.notStrictEqual(p, SHARED_PATH, 'must never use shared /tmp/gatetest-tick-body');
        assert.ok(p.startsWith(tickTmp + path.sep), `expected path under TMPDIR, got ${p}`);
        assert.strictEqual(fs.existsSync(p), false, `temp file not cleaned up: ${p}`);
        seenPaths.push(p);
      }
      assert.deepStrictEqual(fs.readdirSync(tickTmp), [], `round ${round} leaked temp files in TMPDIR`);
    }

    assert.strictEqual(new Set(seenPaths).size, seenPaths.length, 'every invocation must get a unique -o path');
  });

  it('CONTROL: early exit on curl failure removes the temp file cleanly', async () => {
    const { dir, tickTmp } = setupFixture();
    const outRec = path.join(dir, 'early-out');
    const res = await runTick(dir, tickTmp, '/api/scan/worker/tick', {
      STUB_CODE: '000',
      STUB_EXIT: '28',
      STUB_BODY: '',
      STUB_OUT_RECORD: outRec,
    });

    assert.strictEqual(res.code, 1);
    assert.match(res.stderr, /curl exit 28/);
    const usedPath = fs.readFileSync(outRec, 'utf8');
    assert.notStrictEqual(usedPath, SHARED_PATH);
    assert.ok(usedPath.startsWith(tickTmp + path.sep), `expected path under TMPDIR, got ${usedPath}`);
    assert.strictEqual(fs.existsSync(usedPath), false, 'early-exit temp file must be removed');
    assert.deepStrictEqual(fs.readdirSync(tickTmp), [], 'TMPDIR must be empty after early exit');
  });

  it('NEGATIVE: tick.sh has no hardcoded /tmp/gatetest-tick-body and registers an EXIT cleanup trap', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.strictEqual(src.includes(SHARED_PATH), false, 'hardcoded shared /tmp/gatetest-tick-body remains');
    assert.match(src, /\bmktemp\b/);
    assert.match(src, /\btrap\b.*\bEXIT\b/);
  });
});
