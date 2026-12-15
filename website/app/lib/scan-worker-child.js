'use strict';
/**
 * The per-job child's logic (ADR-010). It runs as `gatetest-scanjob`, with no
 * database, no secret and an allowlisted filesystem, reads ONE job document from
 * stdin and answers ONE JSON document on stdout:
 *   { ok: true, result }            a scan result (untrusted; the supervisor validates it)
 *   { ok: true, probe: {...} }      the egress canary, for a probe job
 *   { ok: false, error, terminal }  a refusal or failure
 * Before touching customer data it proves the kernel egress wall from where it
 * stands (its own uid and cgroup), unless the supervisor says it is a labelled
 * development run (`requireWall: false`).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { egressCanary } = require('./scan-egress-canary');

const MAX_JOB_BYTES = 256 * 1024;

async function runChild(text, { canary = egressCanary, loadRunner = (p) => require(path.resolve(p)) } = {}) {
  if (Buffer.byteLength(text) > MAX_JOB_BYTES) return { ok: false, error: 'job document too large', terminal: true };
  let job;
  try { job = JSON.parse(text); } catch { return { ok: false, error: 'job document is not JSON', terminal: true }; }
  if (job.requireWall) {
    const c = await canary();
    if (job.probe) return { ok: true, probe: c };
    if (c.state !== 'blocked') return { ok: false, error: `[wall-not-proven] egress canary ${c.state}: ${c.detail}`, terminal: false };
  } else if (job.probe) {
    return { ok: true, probe: { state: 'not_checked', detail: 'requireWall was false', checks: [] } };
  }
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
  try {
    const runner = loadRunner(job.runnerPath);
    const result = await runner.runScan(job.repoUrl, job.tier, { ref: job.ref || undefined, baseRef: job.baseRef || undefined, token: job.token || undefined, workdir, ...(job.trust !== undefined && job.trust !== null && job.trust !== 'trusted' ? { trust: 'untrusted' } : {}) });
    return { ok: true, result: result === undefined ? null : result };
  } catch (err) {
    return { ok: false, error: `scan crashed: ${err && err.message ? err.message : err}`, terminal: false };
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

module.exports = { runChild, MAX_JOB_BYTES };
