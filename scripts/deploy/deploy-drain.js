#!/usr/bin/env node
'use strict';
// deploy-drain.js - let in-flight hosted scans finish before a deploy restarts gatetest-web.
//
// Why (measured 2026-11-20): every restart killed the 1-2 scans running inside the web process
// (4-5 min each) and threw their work away. Usage, from deploy-on-box.sh:
//   node scripts/deploy/deploy-drain.js wait    set the drain flag, wait until no hosted scan is
//                                               running (hard cap 300 s), then return; ALWAYS exit 0
//   node scripts/deploy/deploy-drain.js clear   remove the flag (after the restart, and in a trap)
//
// The flag is a file (website/app/lib/scan-drain.js): while it exists the tick claims nothing new.
// The running count comes from GET /api/scan/worker/running (CRON_SECRET bearer, loopback). Every
// failure is fail-open and loud: if the count cannot be read the deploy restarts at once and says
// "NOT CHECKED", because a deploy that hangs on its own probe is worse than the kill it prevents.
// Everything is bounded: each request 10 s, the whole wait 300 s. Plain Node, no dependencies.

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { drainFile, DRAIN_CAP_S } = require('../../website/app/lib/scan-drain');
const { readSecret } = require('./queue-drain');

const ENDPOINT = '/api/scan/worker/running';
const REQUEST_TIMEOUT_MS = 10000;

function positiveInt(raw, fallback) {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Poll `count()` until it reports 0 or the cap passes. `count` resolves a number, or rejects when
 * it cannot say. Injected clock and sleep make it testable without waiting.
 * @returns {Promise<{outcome:'idle'|'capped'|'not_checked', running:number|null, waitedMs:number}>}
 */
async function waitForIdle({ count, sleep, now = Date.now, capMs = DRAIN_CAP_S * 1000, intervalMs = 5000, log = () => {} }) {
  const started = now();
  let last = -1;
  for (;;) {
    let running;
    try { running = await count(); } catch (err) { // error-ok - fail-open, reported
      log(`NOT CHECKED - cannot read the running count (${err && err.message ? err.message : err}); restarting without waiting`);
      return { outcome: 'not_checked', running: null, waitedMs: now() - started };
    }
    if (running === 0) return { outcome: 'idle', running: 0, waitedMs: now() - started };
    if (running !== last) { log(`waiting for ${running} running scan(s) to finish`); last = running; }
    const waited = now() - started;
    if (waited >= capMs) {
      log(`CAP: ${running} scan(s) still running after ${Math.round(waited / 1000)}s; restarting anyway (they are handed back to the queue by the SIGTERM release)`);
      return { outcome: 'capped', running, waitedMs: waited };
    }
    await sleep(Math.min(intervalMs, capMs - waited));
  }
}

function getRunning(baseUrl, secret) {
  return new Promise((resolve, reject) => {
    const url = new URL(ENDPOINT, baseUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'GET', headers: { authorization: `Bearer ${secret}` }, timeout: REQUEST_TIMEOUT_MS }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(new Error('response too large')); });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try {
          const n = Number(JSON.parse(body).running);
          return Number.isInteger(n) && n >= 0 ? resolve(n) : reject(new Error('no running count in the answer'));
        } catch { return reject(new Error('unreadable answer')); } // error-ok - rejected, reported
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function setFlag(file, nowMs) {
  fs.writeFileSync(file, `${Math.floor(nowMs / 1000)}\n`, { mode: 0o644 });
}

function clearFlag(file) {
  try { fs.unlinkSync(file); return true; } catch (err) { return err && err.code === 'ENOENT'; } // error-ok - reported by the caller
}

async function main(argv, env = process.env) {
  const log = (m) => process.stdout.write(`[deploy-drain] ${m}\n`);
  const file = drainFile(env);
  if (argv[0] === 'clear') {
    if (!clearFlag(file)) log(`WARNING: could not remove ${file}; it expires on its own after ${DRAIN_CAP_S + 60}s`);
    return 0;
  }
  if (argv[0] !== 'wait') { process.stderr.write('usage: deploy-drain.js wait|clear\n'); return 2; }
  const appDir = env.GATETEST_APP_DIR || '/opt/gatetest';
  const secret = readSecret(path.join(appDir, 'website', '.env.local'));
  const baseUrl = env.GATETEST_TICK_BASE || 'http://127.0.0.1:3000';
  if (!secret) { log('NOT CHECKED - CRON_SECRET not found; restarting without waiting'); return 0; }
  try { setFlag(file, Date.now()); } catch (err) { // error-ok - no flag, so no wait: reported
    log(`NOT CHECKED - cannot write ${file} (${err.message}); restarting without waiting`);
    return 0;
  }
  const capMs = positiveInt(env.GATETEST_DRAIN_CAP_S, DRAIN_CAP_S) * 1000;
  const out = await waitForIdle({
    count: () => getRunning(baseUrl, secret),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    capMs: Math.min(capMs, DRAIN_CAP_S * 1000),
    log,
  });
  log(`${out.outcome} after ${Math.round(out.waitedMs / 1000)}s`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    process.stderr.write(`[deploy-drain] crashed: ${err && err.message}; the deploy goes on\n`);
    process.exit(0);
  });
}

module.exports = { waitForIdle, getRunning, setFlag, clearFlag, main };
