'use strict';

// Control-pair tests for Gate Audit Wave 2A (P1-2, P1-11):
//  - P1-2: GateTest.runModules(['syntax', 'noSlop']) without a license sets
//          requestedModules so the run reports gateStatus='NOT_CHECKED' (exit 3),
//          never 'PASSED' (exit 0). Control: requesting only free modules passes.
//  - P1-11: /api/scan/run treats an engineNotChecked result (engineMeta.engineReason
//          present, e.g. OOM or child crash) as result.error so status="failed" and
//          the customer's paid claim is released ("failed"), not burned ("delivered").

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');

describe('P1-2: CLI --module syntax,noSlop without license reports NOT_CHECKED (exit 3)', () => {
  it('CLI --module syntax,noSlop without a license exits 3 (NOT_CHECKED), while --module syntax exits 0 (PASSED)', () => {
    const dir = makeTempDir('gt-p1-2-');
    const env = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
    delete env.GATETEST_LICENSE_KEY;
    try {
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
      let errUnlicensed = null;
      try {
        execFileSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--module', 'syntax,noSlop', '--json', '--no-artifacts', '--offline'], {
          cwd: dir,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        errUnlicensed = e;
      }
      assert.ok(errUnlicensed, '--module syntax,noSlop without a license must exit non-zero');
      assert.equal(errUnlicensed.status, 3, 'unlicensed explicitly requested module must exit 3 (NOT_CHECKED)');
      const doc = JSON.parse(errUnlicensed.stdout);
      assert.equal(doc.gateStatus, 'NOT_CHECKED');

      const outFree = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--module', 'syntax', '--json', '--no-artifacts', '--offline'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const freeDoc = JSON.parse(outFree);
      assert.equal(freeDoc.gateStatus, 'PASSED', 'control: explicitly requested free module passes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P1-11: /api/scan/run surfaces engineNotChecked (engineReason) as error and releases paid claim', () => {
  it('propagates engineMeta.engineReason into result.error before settlePaidRun and response status', () => {
    const route = fs.readFileSync(path.join(ROOT, 'website/app/api/scan/run/route.ts'), 'utf8');
    assert.match(route, /engineMeta && typeof \(engineMeta as Record<string, unknown>\)\.engineReason === "string"/);
    assert.match(route, /error:\s*engineError/);
    assert.match(route, /settlePaidRun\(\{\s*sessionId,\s*kind:\s*"scan"\s*\},\s*result\.error \? "failed" : "delivered"\)/);
    assert.match(route, /status:\s*result\.error \? "failed" : "complete"/);
  });
});
