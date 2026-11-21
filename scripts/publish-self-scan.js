#!/usr/bin/env node
/**
 * publish-self-scan.js — best-effort publish of the latest self-scan
 * report to gatetest.io for the live trust badge.
 *
 * Runs ON THE PRODUCTION BOX from `scripts/self-scan-if-stale.js`, which
 * `gatetest-self-scan.service` (a timer-driven oneshot with the vault's
 * platform.env) runs when the served commit has no published scan: the commit
 * production is serving scans itself and publishes the result to loopback
 * (the token never leaves the box). The stalled `.github/workflows/ci.yml` still calls it with the
 * GitHub-shaped environment.
 *
 * Reads `gatetest-report-latest.json` from `--report-dir <dir>` or
 * `GATETEST_REPORT_DIR` (default `.gatetest/reports`), derives the badge
 * payload, HMAC-signs the body with `GATETEST_INTERNAL_TOKEN`, and POSTs to
 * `${SELF_SCAN_STATUS_URL || siteUrl()}/api/internal/self-scan-status`.
 * Commit: `SELF_SCAN_COMMIT_SHA`, else `GITHUB_SHA`, else `git rev-parse HEAD`.
 *
 * The target must be https on the site's own host or http on loopback
 * (`checkTarget`); anything else is REFUSED (exit 1) before a byte is sent.
 * Three outcomes, each printed once on stderr, the token never:
 *   PUBLISHED    exit 0, the endpoint answered 2xx
 *   NOT CHECKED  exit 0, nothing was sent (no token, no report, no commit)
 *   FAILED       exit 1, a request was made and refused or never arrived,
 *                or the target was REFUSED
 * The caller decides what exit 1 costs: the systemd unit shows it as a failed
 * run in the journal; the legacy CI call ignores it (`|| true`).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { siteUrl, siteHost } = require('../src/core/site-url');

function envOr(name, fallback) {
  const v = process.env[name];
  return v && v.trim() ? v : fallback;
}

function reportDir(argv) {
  const i = argv.indexOf('--report-dir');
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  return envOr('GATETEST_REPORT_DIR', '.gatetest/reports');
}

function resolveCommitSha() {
  const fromEnv = envOr('SELF_SCAN_COMMIT_SHA', '') || envOr('GITHUB_SHA', '');
  if (fromEnv) return fromEnv.trim().toLowerCase();
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().toLowerCase();
  } catch {
    return '';
  }
}

function readSelfScanReport(dir) {
  const reportPath = path.resolve(process.cwd(), dir, 'gatetest-report-latest.json');
  if (!fs.existsSync(reportPath)) {
    return { ok: false, error: `no report at ${reportPath}` };
  }
  try {
    const raw = fs.readFileSync(reportPath, 'utf-8');
    return { ok: true, report: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: `failed to parse report: ${err.message}` };
  }
}

function deriveBadgePayload(report) {
  const gt = report.gatetest || {};
  const summary = report.summary || {};
  const modules = summary.modules || {};
  const checks = summary.checks || {};
  const commitSha = resolveCommitSha();

  if (!commitSha) {
    return { ok: false, error: 'no commit: SELF_SCAN_COMMIT_SHA and GITHUB_SHA unset and git rev-parse HEAD failed' };
  }

  return {
    ok: true,
    payload: {
      gateStatus: gt.gateStatus === 'PASSED' ? 'PASSED' : 'BLOCKED',
      errorCount: Number(checks.errors || 0),
      warningCount: Number(checks.warnings || 0),
      modulesPassedCount: Number(modules.passed || 0),
      modulesTotalCount: Number(modules.total || 0),
      scannedAt: gt.timestamp || new Date().toISOString(),
      commitSha,
    },
  };
}

async function postPayload(url, body, signature) {
  // Node 22 ships global fetch — no extra dep.
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-signature': signature,
    },
    body,
    // A hung endpoint must not hold the caller (the box unit has a start timeout).
    signal: AbortSignal.timeout(15000),
    // A redirect would re-send the signed body to wherever it points: it is an error.
    redirect: 'error',
  });
  return { status: res.status, text: await res.text().catch(() => '') };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Where a signed publish may go: https on the site's own host (siteHost(), the one
 * definition), or plain http on loopback for the box-local case, which is what the
 * deploy unit uses (the web unit binds 127.0.0.1:3000, so the signature never goes
 * out through the front door). Anything else is refused before a byte is sent.
 */
function checkTarget(baseUrl) {
  let u;
  try { u = new URL(baseUrl); } catch { return { ok: false, error: 'target is not a URL' }; }
  if (u.protocol === 'https:' && u.host === siteHost()) return { ok: true };
  if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) return { ok: true };
  return { ok: false, error: `target ${u.protocol}//${u.host} is neither https on ${siteHost()} nor http on loopback` };
}

const NOT_CHECKED = '[publish-self-scan] NOT CHECKED - ';

/** Returns the process exit code: 0 published or not checked, 1 failed. */
async function main(argv) {
  const baseUrl = envOr('SELF_SCAN_STATUS_URL', siteUrl()).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/api/internal/self-scan-status`;
  const secret = envOr('GATETEST_INTERNAL_TOKEN', '');
  const target = checkTarget(baseUrl);
  if (!target.ok) {
    process.stderr.write(`[publish-self-scan] REFUSED - ${target.error}; nothing was sent\n`);
    return 1;
  }

  if (!secret) {
    process.stderr.write(`${NOT_CHECKED}GATETEST_INTERNAL_TOKEN is not set; nothing was published\n`);
    return 0;
  }
  const reportRead = readSelfScanReport(reportDir(argv));
  if (!reportRead.ok) {
    process.stderr.write(`${NOT_CHECKED}${reportRead.error}; nothing was published\n`);
    return 0;
  }
  const derived = deriveBadgePayload(reportRead.report);
  if (!derived.ok) {
    process.stderr.write(`${NOT_CHECKED}${derived.error}; nothing was published\n`);
    return 0;
  }

  const rawBody = JSON.stringify(derived.payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  try {
    const result = await postPayload(endpoint, rawBody, signature);
    if (result.status >= 200 && result.status < 300) {
      process.stderr.write(
        `[publish-self-scan] PUBLISHED (${result.status}) ${derived.payload.gateStatus} for ${derived.payload.commitSha.slice(0, 12)} to ${endpoint}\n`,
      );
      return 0;
    }
    process.stderr.write(`[publish-self-scan] FAILED (${result.status}) - ${result.text.slice(0, 200)}\n`);
  } catch (err) {
    process.stderr.write(`[publish-self-scan] FAILED - network error: ${err.message}\n`);
  }
  return 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[publish-self-scan] FAILED - crashed: ${err.message}\n`);
      process.exit(1);
    },
  );
}

module.exports = { main, deriveBadgePayload, resolveCommitSha, checkTarget };
