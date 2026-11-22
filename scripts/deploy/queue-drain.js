#!/usr/bin/env node
'use strict';
// queue-drain.js — keep the hosted scan queue draining from the box (GT-F.120).
//
// Why: each POST /api/scan/worker/tick claims at most ONE job, and the only
// other driver was gatetest-tick.timer (every 2 minutes), so a scan could wait
// two minutes to start. This long-lived loop asks again at once while work
// exists and sleeps while the queue is quiet. The timer stays as the sweeper:
// it reclaims stuck rows and is the backstop if this service is down.
//
// Each lane POSTs the tick; the tick answers `claimed: true` when it ran a job.
//   claimed          -> ask again immediately
//   idle / deferred  -> sleep GATETEST_DRAIN_IDLE_MS (default 3000)
//   HTTP / network   -> exponential backoff, capped at 60 s, then resume
// SIGTERM lets in-flight requests finish, then exits 0.
//
// Base URL and secret resolve exactly as scripts/deploy/tick.sh does: the
// secret is read from <app>/website/.env.local without sourcing the file, and
// is never printed. Plain Node, no dependencies. Logs one line per state change.

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const ENDPOINT = '/api/scan/worker/tick';
const REQUEST_TIMEOUT_MS = 300000;
const BACKOFF_MAX_MS = 60000;

function clampLanes(raw) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return 2;
  return Math.min(8, Math.max(1, n));
}

function positiveInt(raw, fallback) {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** CRON_SECRET from the env file, the way tick.sh reads it; '' when absent. */
function readSecret(envFile) {
  let text;
  try { text = fs.readFileSync(envFile, 'utf8'); } catch { return ''; }
  const line = text.split('\n').find((l) => l.startsWith('CRON_SECRET='));
  if (!line) return '';
  return line.slice('CRON_SECRET='.length).replace(/["'\r]/g, '');
}

function backoffMs(failures, baseMs) {
  return Math.min(BACKOFF_MAX_MS, baseMs * 2 ** Math.max(0, failures - 1));
}

/** One authenticated POST. Resolves {status, body}; rejects on network error/timeout. */
function postTick(baseUrl, secret, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(ENDPOINT, baseUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Length': 0 },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (data.length < 65536) data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** Classify a tick response: 'claimed' | 'quiet' | 'error:<why>'. */
function classify(res) {
  if (res.status !== 200) return `error:HTTP ${res.status}`;
  let json;
  try { json = JSON.parse(res.body); } catch { return 'error:unparseable body'; }
  if (json && json.ok === false) return `error:tick ok:false ${String(json.error || '').slice(0, 120)}`;
  return json && json.claimed === true ? 'claimed' : 'quiet';
}

function sleep(ms, state) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    state.wake.push(() => { clearTimeout(t); resolve(); });
  });
}

async function runLane(id, cfg, state, log) {
  let failures = 0;
  let last = '';
  while (!state.stopping) {
    let outcome;
    try {
      outcome = classify(await postTick(cfg.baseUrl, cfg.secret, cfg.timeoutMs));
    } catch (err) {
      outcome = `error:${err && err.code ? err.code : (err && err.message) || 'request failed'}`;
    }
    const kind = outcome.split(':')[0];
    if (kind !== last) { log(`lane ${id} ${outcome.replace(':', ' ')}`); last = kind; }
    if (kind === 'claimed') { failures = 0; continue; }
    if (state.stopping) break;
    if (kind === 'error') failures += 1; else failures = 0;
    await sleep(kind === 'error' ? backoffMs(failures, cfg.backoffBaseMs) : cfg.idleMs, state);
  }
}

function resolveConfig(env) {
  const appDir = env.GATETEST_APP_DIR || '/opt/gatetest';
  return {
    secret: readSecret(path.join(appDir, 'website', '.env.local')),
    baseUrl: env.GATETEST_TICK_BASE || 'http://127.0.0.1:3000',
    lanes: clampLanes(env.GATETEST_DRAIN_LANES === undefined ? 2 : env.GATETEST_DRAIN_LANES),
    idleMs: positiveInt(env.GATETEST_DRAIN_IDLE_MS, 3000),
    backoffBaseMs: positiveInt(env.GATETEST_DRAIN_BACKOFF_BASE_MS, 1000),
    timeoutMs: positiveInt(env.GATETEST_DRAIN_TIMEOUT_MS, REQUEST_TIMEOUT_MS),
  };
}

async function main(env = process.env) {
  const log = (m) => process.stdout.write(`queue-drain ${m}\n`);
  const cfg = resolveConfig(env);
  if (!cfg.secret) {
    process.stderr.write('queue-drain: CRON_SECRET not set in the app env file\n');
    return 1;
  }
  const state = { stopping: false, wake: [] };
  process.on('SIGTERM', () => {
    log('SIGTERM: finishing in-flight requests');
    state.stopping = true;
    state.wake.splice(0).forEach((w) => w());
  });
  log(`start lanes=${cfg.lanes} idle_ms=${cfg.idleMs} base=${cfg.baseUrl}`);
  await Promise.all(Array.from({ length: cfg.lanes }, (_, i) => runLane(i + 1, cfg, state, log)));
  log('stopped');
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`queue-drain: crashed: ${err && err.message}\n`);
    process.exit(1);
  });
}

module.exports = { clampLanes, readSecret, backoffMs, classify, resolveConfig };
