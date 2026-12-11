#!/usr/bin/env node
'use strict';
/**
 * medic-proof — dry-run of the proof-after-deploy steps in docs/ops/MEDIC.md.
 *
 * Read-only: it GETs the medic board and heartbeat of a base URL and runs the
 * run-log reader over a log answer. It sets no budget env, flips no control,
 * spends nothing. Every step prints JSON with status ok | failed | not_checked;
 * a step that could not read its source is never `ok`.
 *
 *   node scripts/ops/medic-proof.js --base-url https://host [--logs-file answer.json]
 *   env: MEDIC_ADMIN_TOKEN (Bearer, for /api/medic/status)
 * Exit: 0 all ok, 1 any failed, 3 any not_checked (and none failed).
 */
const fs = require('fs');
const path = require('path');
const { logsFromAnswer } = require('../../website/app/lib/heal/ci-run');

const TIMEOUT_MS = 8000;

async function defaultFetch(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

const step = (id, status, reason, evidence) => ({ id, status, reason, ...(evidence ? { evidence } : {}) });

function caseEntry(board, id) {
  if (Array.isArray(board)) return board.find((c) => c && (c.id === id || c.case_id === id || c.caseId === id)) || null;
  if (board && typeof board === 'object') return board[id] || null;
  return null;
}

async function statusSteps(base, token, fetcher) {
  if (!token) {
    const why = 'MEDIC_ADMIN_TOKEN not set; the board is admin-only';
    return [step('board-ci-main-red', 'not_checked', why), step('controls-fixer', 'not_checked', why)];
  }
  let res;
  try { res = await fetcher(`${base}/api/medic/status`, { Authorization: `Bearer ${token}` }); }
  catch (err) {
    const why = `status unreadable: ${err instanceof Error ? err.message : String(err)}`;
    return [step('board-ci-main-red', 'not_checked', why), step('controls-fixer', 'not_checked', why)];
  }
  if (res.status !== 200 || !res.body || typeof res.body !== 'object') {
    const why = `status answered HTTP ${res.status} with ${res.body ? 'an unexpected body' : 'no JSON'}`;
    const st = res.status === 401 || res.status === 403 || res.status === 503 ? 'not_checked' : 'failed';
    return [step('board-ci-main-red', st, why), step('controls-fixer', st, why)];
  }
  const entry = caseEntry(res.body.board, 'ci:main-red');
  const board = entry
    ? step('board-ci-main-red', 'ok', 'the board carries the ci:main-red case', { verdict: entry.verdict || entry.status || null })
    : step('board-ci-main-red', 'failed', 'the board has no ci:main-red case');
  const fixer = typeof res.body.fixer === 'boolean'
    ? step('controls-fixer', 'ok', `fixer control readable (${res.body.fixer ? 'armed' : 'off'}); this script never changes it`, { fixer: res.body.fixer })
    : step('controls-fixer', 'failed', 'the status answer has no boolean fixer control');
  return [board, fixer];
}

async function heartbeatStep(base, fetcher) {
  try {
    const res = await fetcher(`${base}/api/medic/heartbeat`, {});
    const st = res.body && res.body.status;
    if (res.status === 200 && st === 'fresh') return step('heartbeat', 'ok', 'last sweep is fresh', res.body);
    if (st === 'not_checked') return step('heartbeat', 'not_checked', 'heartbeat reports not_checked', res.body);
    if (st === 'stale') return step('heartbeat', 'failed', 'the sweep tick is stale', res.body);
    return step('heartbeat', 'failed', `heartbeat answered HTTP ${res.status} with an unknown shape`);
  } catch (err) {
    return step('heartbeat', 'not_checked', `heartbeat unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The run-log reader over one answer; null answer means nothing was supplied. */
function logsStep(answer) {
  if (answer === undefined) return step('run-logs-shape', 'not_checked', 'no run-logs answer supplied (--logs-file)');
  const parsed = logsFromAnswer(answer);
  if (!parsed.ok) return step('run-logs-shape', 'failed', `reader refuses this logs shape: ${parsed.reason}; a fixer row would end failed with nothing spent`);
  if (!parsed.failedSteps.length && !parsed.log) return step('run-logs-shape', 'failed', 'parsed but carries no failed steps and no log text');
  return step('run-logs-shape', 'ok', 'run logs parsed', { failedSteps: parsed.failedSteps, logChars: parsed.log.length });
}

async function runProof({ baseUrl, token, logsAnswer, fetcher = defaultFetch } = {}) {
  if (!baseUrl) return { ok: false, steps: [step('base-url', 'not_checked', 'no --base-url given')] };
  const base = String(baseUrl).replace(/\/+$/, '');
  const steps = [...(await statusSteps(base, token, fetcher)), await heartbeatStep(base, fetcher), logsStep(logsAnswer)];
  return { baseUrl: base, steps, ok: steps.every((s) => s.status === 'ok') };
}

function exitCodeOf(result) {
  if (result.steps.some((s) => s.status === 'failed')) return 1;
  return result.steps.some((s) => s.status === 'not_checked') ? 3 : 0;
}

async function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  let logsAnswer;
  const file = arg('--logs-file');
  if (file) {
    try { logsAnswer = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch { logsAnswer = null; }
  }
  const result = await runProof({ baseUrl: arg('--base-url'), token: process.env.MEDIC_ADMIN_TOKEN, logsAnswer });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return exitCodeOf(result);
}

module.exports = { runProof, logsStep, exitCodeOf };
if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c));
