'use strict';

// =============================================================================
// .gluecron/workflows/daily-full-scan.yml: the shape that makes the daily
// full-power self-scan real (Craig 2026-11-21). Each assertion is a way the job
// could keep running green while scanning nothing: no schedule, no dispatch, a
// narrower suite, an unverified report, no artifact, a soft-failed scan, or a
// step with no timeout. The control is the sibling nightly (dogfood-nightly.yml),
// which has a schedule but neither `--suite full` nor verify-report: the same
// reader must say so, proving the checks can fail.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WF = path.join(ROOT, '.gluecron', 'workflows', 'daily-full-scan.yml');
const CONTROL = path.join(ROOT, '.gluecron', 'workflows', 'dogfood-nightly.yml');

function yamlLib() {
  try { return require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { return require('js-yaml'); }
}

/** Every fact the shape test pins, read from one workflow file's text. */
function shape(file) {
  const text = fs.readFileSync(file, 'utf8');
  const doc = yamlLib().load(text);
  const on = doc.on || doc[true] || {};
  const steps = Object.values(doc.jobs).flatMap((j) => j.steps || []);
  const runs = steps.filter((s) => typeof s.run === 'string');
  const scan = steps.find((s) => typeof s.run === 'string' && /--suite full/.test(s.run));
  return {
    doc, steps, runs, scan,
    schedule: Array.isArray(on.schedule) && on.schedule.length > 0 ? on.schedule : null,
    dispatch: Object.prototype.hasOwnProperty.call(on, 'workflow_dispatch'),
    verifies: runs.some((s) => /verify-report/.test(s.run)),
    uploads: steps.some((s) => typeof s.uses === 'string' && /upload-artifact/.test(s.uses)),
    runners: Object.values(doc.jobs).map((j) => j['runs-on']),
  };
}

describe('daily full-power scan workflow', () => {
  const s = shape(WF);

  it('has a daily schedule that avoids the 03:15 and 05:00 nightlies, and a manual dispatch', () => {
    assert.ok(s.schedule, 'on.schedule is missing: the scan would never fire on its own');
    for (const { cron } of s.schedule) {
      const [min, hour, dom, mon, dow] = cron.trim().split(/\s+/);
      assert.deepEqual([dom, mon, dow], ['*', '*', '*'], `${cron} is not daily`);
      assert.ok(!(hour === '3' && min === '15'), 'collides with dogfood-nightly');
      assert.ok(!(hour === '5' && min === '0'), 'collides with the precision corpus');
    }
    assert.ok(s.dispatch, 'workflow_dispatch is missing');
  });

  it('runs the full suite, uncapped: no diff mode, no skipped module, no lowered gate', () => {
    assert.ok(s.scan, 'no step runs --suite full');
    assert.match(s.scan.run, /--suite full/);
    assert.match(s.scan.run, /--json/);
    assert.doesNotMatch(s.scan.run, /--diff|--skip-module|--include\b|--max-files|--quick/);
  });

  it('verifies the signed report and uploads it as an artifact', () => {
    assert.ok(s.verifies, 'verify-report never runs');
    assert.ok(s.uploads, 'no upload-artifact step');
    const up = s.steps.find((x) => /upload-artifact/.test(x.uses || ''));
    assert.equal(up.with.name, 'daily-full-scan');
  });

  it('never soft-fails the scan or the verdict', () => {
    for (const step of s.steps) {
      if (/upload-artifact/.test(step.uses || '')) continue;
      assert.notEqual(step['continue-on-error'], true, `${step.name} has continue-on-error`);
    }
  });

  it('runs on the self runner with a job budget, and every run step has its own timeout', () => {
    assert.deepEqual(s.runners, ['self']);
    const job = Object.values(s.doc.jobs)[0];
    assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 55, 'job budget out of range');
    assert.ok(s.runs.length >= 3);
    for (const step of s.runs) {
      assert.match(step.run, /\btimeout\s+\d+/, `${step.name} has no \`timeout\` wrapper`);
    }
  });

  it('control: the sibling nightly fails these same checks, so they can fail', () => {
    const c = shape(CONTROL);
    assert.ok(c.schedule, 'the control must have a schedule or this proves nothing');
    assert.equal(c.scan, undefined, 'dogfood-nightly must not run --suite full');
    assert.equal(c.verifies, false);
    assert.equal(c.uploads, false);
  });
});

describe('daily full-power scan verdict', () => {
  const { judge, parseBanner } = require('../scripts/ops/daily-full-scan-verdict');
  const good = () => ({
    sha: 'abc', scanExit: 0, verifyExit: 0, filesTotal: '4974',
    banner: parseBanner('[GateTest] Scanning 4937 files in 2 packages across 92 modules (4937 in scope) · suite full'),
    report: { counts: { blocking: 0 }, notChecked: [], notCheckedModules: [], coverage: null },
    signed: { signature: { algorithm: 'HMAC-SHA256' }, summary: { modules: { passed: 85, failed: 0 } }, provenance: { modules: { skipped: [], deferred: [] } } },
  });

  it('control: a complete, signed, verified, clean scan is GREEN', () => {
    assert.deepEqual(judge(good()).red, []);
  });

  for (const [what, mutate, expect] of [
    ['a crash', (f) => { f.scanExit = 137; }, /did not complete/],
    ['a timeout', (f) => { f.scanExit = 124; }, /124 is the timeout/],
    ['no report', (f) => { f.report = null; }, /no readable JSON/],
    ['a missing signed report', (f) => { f.signed = null; }, /signed report is missing/],
    ['an unsigned report', (f) => { f.signed.signature = undefined; }, /unsigned/],
    ['a failed verify', (f) => { f.verifyExit = 1; }, /verify-report failed/],
    ['a verify that never ran', (f) => { f.verifyExit = null; }, /not run/],
    ['files read well under the files total', (f) => { f.banner = { files: 4000, inScope: 4000 }; }, /under 95%/],
    ['a missing banner', (f) => { f.banner = null; }, /not checked/],
    ['unread files', (f) => { f.report.notChecked = [{ path: 'x' }]; }, /never read/],
    ['a crashed module', (f) => { f.report.notCheckedModules = [{ module: 'm' }]; }, /crashed/],
    ['a blocking finding', (f) => { f.report.counts.blocking = 3; }, /3 blocking/],
  ]) {
    it(`RED on ${what}`, () => {
      const f = good(); mutate(f);
      assert.ok(judge(f).red.some((r) => expect.test(r)), `${what} was not reported RED`);
    });
  }
});

module.exports = { shape };
