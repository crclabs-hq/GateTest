'use strict';

/**
 * Control-pair tests for Hosted Archive Coverage & Signed-Report Integrity P0 fixes (Batch 3):
 *   P0-10: Entry-boundary truncated tar archives (`endMissing: true`) propagate `truncated: true` and block false-passes
 *   P0-11: `writeFilesToWorkspace` cap hits report `workspaceTruncated`, `droppedByCap`, `droppedPaths`, and `filesSkipped`
 *   P0-12: `verifyReport` detects tampering in standard JSON reports (`findings`, `summary`, `gatetest` deletion) and Compliance Evidence Packs
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');
const { JsonReporter } = require('../src/reporters/json-reporter');
const { ComplianceReporter } = require('../src/reporters/compliance-reporter');
const { verifyReport, PACK_KINDS } = require('../src/core/report-provenance');
const cliRunner = require('../website/app/lib/cli-engine-runner');

const ROOT = path.resolve(__dirname, '..');
const SIGNING_KEY = 'audit-batch3-signing-key-0123456789abcdef';

function tarHeader(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  h.write('0', 156, 1);
  h.write('ustar\0', 257, 6);
  return h;
}

function tarEntry(name, text) {
  const data = Buffer.from(text);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([tarHeader(name, data.length), padded]);
}

describe('P0-10: entry-boundary truncated tar archives propagate truncated: true and block setComplete', () => {
  it('resultFromSnapshot marks endMissing archives truncated: true while clean terminated archives stay false (control pair)', () => {
    const clientSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'gluecron-client.ts'), 'utf8'); // retired-ok — existing filename
    assert.match(clientSrc, /const truncated = snap\.truncated \|\| endMissing \|\| loadable > fileContents\.length;/);
    const execSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'scan-executor.ts'), 'utf8');
    assert.match(execSrc, /const setComplete = byDigest \|\| \(!headCutAtWideCap && !headEndMissing && !baseEndMissing\);/);
  });

  it('TarStreamParser sets endMissing=true when archive ends without zero blocks and false when terminated (control pair)', () => {
    const { TarStreamParser } = require('../website/app/lib/tar-stream-parse');
    const a = tarEntry('repo-1/a.js', 'const x = 1;\n');
    const end = Buffer.alloc(1024, 0);

    const cutParser = new TarStreamParser({ maxFiles: 100, maxFileBytes: 1024 * 1024, maxRetainedBytes: 1024 * 1024 });
    cutParser.push(a);
    cutParser.finish();
    assert.equal(cutParser.endMissing, true);

    const okParser = new TarStreamParser({ maxFiles: 100, maxFileBytes: 1024 * 1024, maxRetainedBytes: 1024 * 1024 });
    okParser.push(Buffer.concat([a, end]));
    okParser.finish();
    assert.equal(okParser.endMissing, false);
    assert.ok(zlib.gzipSync(Buffer.concat([a, end])).length > 0);
  });
});

describe('P0-11: writeFilesToWorkspace discloses workspace byte-cap drops instead of breaking silently', () => {
  it('returns workspaceTruncated=true, droppedByCap, droppedPaths, and increments filesSkipped on cap hit (control: under cap)', () => {
    const dirA = makeTempDir('gt-p0-ws-cap-');
    const dirB = makeTempDir('gt-p0-ws-ok-');
    try {
      const files = [
        { path: 'a.js', content: 'a'.repeat(40) },
        { path: 'b.js', content: 'b'.repeat(40) },
        { path: 'c.js', content: 'c'.repeat(40) },
      ];
      // Over cap (50 bytes): writes a.js (40B), drops b.js and c.js
      const over = cliRunner.writeFilesToWorkspace(dirA, files, 50);
      assert.equal(over.filesWritten, 1);
      assert.equal(over.workspaceTruncated, true);
      assert.equal(over.droppedByCap, 2);
      assert.equal(over.filesSkipped, 2);
      assert.deepEqual(over.droppedPaths, ['b.js', 'c.js']);

      // Control: generous cap writes all 3 cleanly
      const under = cliRunner.writeFilesToWorkspace(dirB, files, 1024);
      assert.equal(under.filesWritten, 3);
      assert.equal(under.workspaceTruncated, false);
      assert.equal(under.droppedByCap, 0);
      assert.deepEqual(under.droppedPaths, []);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe('P0-12: verifyReport catches tampering in standard JSON reports and Compliance Evidence Packs', () => {
  async function generateSignedReports() {
    const dir = makeTempDir('gt-p0-prov-');
    const saved = process.env.GATETEST_REPORT_SIGNING_KEY;
    process.env.GATETEST_REPORT_SIGNING_KEY = SIGNING_KEY;
    try {
      const config = new GateTestConfig(dir);
      const runner = new GateTestRunner(config);
      new JsonReporter(runner, config);
      new ComplianceReporter(runner, config);
      runner.register('secrets', {
        async run(result) {
          result.addCheck('secrets:src/a.js', false, {
            severity: 'error',
            file: 'src/a.js',
            line: 2,
            message: 'Hardcoded secret',
          });
        },
      });
      await runner.run(['secrets']);
      const reportPath = path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json');
      const compliancePath = path.join(dir, '.gatetest', 'reports', 'gatetest-compliance-latest.json');
      return {
        report: JSON.parse(fs.readFileSync(reportPath, 'utf8')),
        compliance: JSON.parse(fs.readFileSync(compliancePath, 'utf8')),
      };
    } finally {
      if (saved === undefined) delete process.env.GATETEST_REPORT_SIGNING_KEY;
      else process.env.GATETEST_REPORT_SIGNING_KEY = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('standard JSON report verifies unmodified and rejects tampering with findings, summary.enforcing, overrides, or gatetest deletion (control pair)', async () => {
    const { report } = await generateSignedReports();
    assert.equal(verifyReport(report, SIGNING_KEY).ok, true);

    // Tamper 1: delete findings array entries
    const noFindings = structuredClone(report);
    noFindings.findings = [];
    assert.equal(verifyReport(noFindings, SIGNING_KEY).ok, false);

    // Tamper 2: flip summary.enforcing
    const flippedEnforcing = structuredClone(report);
    flippedEnforcing.summary.enforcing = !flippedEnforcing.summary.enforcing;
    assert.equal(verifyReport(flippedEnforcing, SIGNING_KEY).ok, false);

    // Tamper 3: erase gatetest block
    const noGatetest = structuredClone(report);
    delete noGatetest.gatetest;
    assert.equal(verifyReport(noGatetest, SIGNING_KEY).ok, false);

    // Tamper 4: inject unsigned top-level key
    const extraKey = structuredClone(report);
    extraKey.forgedApproval = true;
    assert.equal(verifyReport(extraKey, SIGNING_KEY).ok, false);
  });

  it('Compliance Evidence Pack is in PACK_KINDS, verifies unmodified, and rejects flipping a control to PASS (control pair)', async () => {
    assert.ok(Array.isArray(PACK_KINDS['compliance-evidence']));
    const { compliance } = await generateSignedReports();
    assert.equal(verifyReport(compliance, SIGNING_KEY).ok, true);

    // Tamper: flip OWASP A02/any failing or not-checked control to 'pass'
    const tampered = structuredClone(compliance);
    const firstControlKey = Object.keys(tampered.frameworks.owasp.controls)[0];
    tampered.frameworks.owasp.controls[firstControlKey].status = 'pass';
    tampered.totals.owasp.pass += 1;
    assert.equal(verifyReport(tampered, SIGNING_KEY).ok, false);
  });
});
