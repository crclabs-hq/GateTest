'use strict';

/**
 * GT-C.34 wiring: runs the no-CI test run (src/core/no-ci-test-run.js) for a PR
 * scan through an injected microVM broker and returns the comment section.
 * Nothing here executes customer code: the only execution path is
 * `deps.broker.dispatch(spec)`, a microVM job built by the job contract.
 * When no broker, snapshot provider or compute tier is configured the section
 * says NOT CHECKED with the reason; it never reads as a pass.
 */

const core = require('../../../src/core/no-ci-test-run');

const COMPUTE_TIER_ENV = 'GATETEST_NO_CI_COMPUTE_TIER';

function payloadSize(result) {
  const p = result && result.resultPayload;
  if (p === undefined || p === null) return NaN;
  return Buffer.byteLength(typeof p === 'string' ? p : JSON.stringify(p), 'utf8');
}

function failureDetail(err) {
  return err && err.message ? err.message : String(err);
}

async function safeCall(fn, label) {
  try { return { ok: true, value: await fn() }; } catch (err) { // error-ok: every failure becomes a NOT CHECKED line, never a pass
    const detail = failureDetail(err);
    return { ok: false, reason: `${label} failed: ${detail}` };
  }
}

function section(request, dispatch, meter, note) {
  const body = core.renderTestRunSection(request, dispatch, meter);
  return note && body ? `${body}\n\n${note}` : body;
}

/**
 * runNoCiTestRun({ repository, sha, scanId, tenantId, env }, deps) -> { section, status, request, meter }
 * deps: { listFiles(repo, sha), readFile(path), snapshot(repo, sha) -> {sha256, uri},
 *         broker: { dispatch(spec, { command }) }, recordLedger(insert), now() }
 */
async function runNoCiTestRun(input, deps) {
  const i = input || {};
  const d = deps || {};
  const env = i.env || process.env;
  const computeTier = String(env[COMPUTE_TIER_ENV] || '').trim() || undefined;

  if (typeof d.listFiles !== 'function') {
    const request = { ok: false, status: 'NOT CHECKED', reason: 'repository file list unavailable', job: null };
    return { section: section(request), status: 'NOT CHECKED', request, meter: null };
  }
  const listed = await safeCall(() => d.listFiles(i.repository, i.sha), 'file listing');
  const files = listed.ok ? listed.value : null;

  let snap = {};
  if (typeof d.snapshot === 'function') {
    const s = await safeCall(() => d.snapshot(i.repository, i.sha), 'snapshot');
    if (s.ok && s.value) snap = s.value;
  }
  const request = core.buildNoCiTestRunRequest({
    files, readFile: d.readFile, computeTier, scanId: i.scanId, tenantId: i.tenantId,
    snapshotSha256: snap.sha256, snapshotUri: snap.uri,
  });
  if (request.status === 'SKIPPED') return { section: '', status: 'SKIPPED', request, meter: null };
  if (!request.ok) return { section: section(request), status: 'NOT CHECKED', request, meter: null };

  if (!d.broker || typeof d.broker.dispatch !== 'function') {
    const nc = { ok: false, status: 'NOT CHECKED', reason: 'no microVM broker configured for isolated test runs', job: null };
    return { section: section(nc), status: 'NOT CHECKED', request: nc, meter: null };
  }
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const started = now();
  const ran = await safeCall(() => d.broker.dispatch(request.job.spec, { command: request.job.command }), 'microVM dispatch');
  const durationSeconds = (now() - started) / 1000;
  if (!ran.ok) {
    const nc = { ok: false, status: 'NOT CHECKED', reason: ran.reason, job: null };
    return { section: section(nc), status: 'NOT CHECKED', request: nc, meter: null };
  }
  const meter = core.buildMeterRecord({
    scanId: i.scanId, tenantId: i.tenantId, tier: computeTier, durationSeconds, payloadBytes: payloadSize(ran.value),
  });
  let note = '';
  if (meter.ok && typeof d.recordLedger === 'function') {
    const led = await safeCall(() => d.recordLedger(core.buildLedgerInsert(meter.record)), 'ledger write');
    if (!led.ok) note = `Ledger: NOT CHECKED, ${led.reason}`;
  } else if (!meter.ok) {
    note = `Ledger: NOT CHECKED, ${meter.reason}`;
  }
  return { section: section(request, ran.value, meter, note), status: 'RAN', request, meter };
}

/** The comment section for a claimed PR job; '' when not a PR, no runner, or the repo has CI. Never throws. */
async function noCiSectionFor({ noCiTestRun, target, job, repository, env }) {
  if (typeof noCiTestRun !== 'function' || !target || !target.pull_request_number) return '';
  const repo = target.repository || repository;
  try {
    const out = await noCiTestRun({ repository: repo, sha: target.sha || job.sha, scanId: String(job.id), tenantId: String(repo || '').split('/')[0], env });
    return out && typeof out.section === 'string' ? out.section : '';
  } catch (err) { // error-ok: a failed test-run section must never hide the scan verdict
    console.error('[scan-worker] no-CI test run failed:', err && err.message ? err.message : err);
    return '### Test run (no CI detected)\n\nNOT CHECKED: the test run could not be started';
  }
}

module.exports = { COMPUTE_TIER_ENV, runNoCiTestRun, noCiSectionFor };
