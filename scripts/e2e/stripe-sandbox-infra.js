'use strict';
/**
 * GT-C.28 local infrastructure for the Sandbox proof: a throwaway Postgres cluster on loopback, the app
 * (`next dev`) and `stripe listen`. Everything started here is stopped by PID in stop(); the key is passed to
 * the Stripe CLI through its environment (STRIPE_API_KEY), never argv. Never touches the box.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const PG_PORT = 54329;
const APP_PORT = 3190;
const PG_BIN = ['/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/opt/postgresql@16/bin'].find((d) => fs.existsSync(path.join(d, 'initdb')));

class NotChecked extends Error {}

function which(bin) { const r = spawnSync('which', [bin], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch { /* error-ok: polled until the deadline */ } await sleep(1000); }
  throw new NotChecked(`${what} did not become ready in ${Math.round(ms / 1000)}s`);
}
const portFree = (port) => new Promise((res) => { const s = net.createServer(); s.once('error', () => res(false)); s.listen(port, '127.0.0.1', () => s.close(() => res(true))); });

const activeStops = new Set();
let shuttingDown = false;

/** @returns {{ env: object, baseUrl: string, stop: () => Promise<void> }} */
async function start({ root, outDir, stripeKey, sessionSecret }) {
  const pids = [];
  const stop = async () => {
    activeStops.delete(stop);
    for (const c of pids.splice(0).reverse()) { try { await c(); } catch { /* error-ok: already gone */ } }
  };
  activeStops.add(stop);
  try {
    if (!PG_BIN) throw new NotChecked('a local Postgres (initdb) is needed: brew install postgresql@17');
    const stripeCli = which('stripe');
    if (!stripeCli) throw new NotChecked('the Stripe CLI is needed for webhook delivery (stripe listen): install it, then re-run');
    if (!(await portFree(PG_PORT)) || !(await portFree(APP_PORT))) throw new NotChecked(`ports ${PG_PORT} and ${APP_PORT} must be free`);
    const data = path.join(outDir, 'pgdata');
    fs.rmSync(data, { recursive: true, force: true });
    const init = spawnSync(path.join(PG_BIN, 'initdb'), ['-D', data, '-A', 'trust', '-U', 'proof', '-E', 'UTF8'], { encoding: 'utf8' });
    if (init.status !== 0) throw new NotChecked('initdb failed');
    const pg = spawnSync(path.join(PG_BIN, 'pg_ctl'), ['-D', data, '-o', `-p ${PG_PORT} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${outDir}`, '-l', path.join(outDir, 'pg.log'), '-w', 'start'], { encoding: 'utf8' });
    if (pg.status !== 0) throw new NotChecked('postgres did not start');
    pids.push(() => spawnSync(path.join(PG_BIN, 'pg_ctl'), ['-D', data, '-m', 'fast', 'stop']));
    spawnSync(path.join(PG_BIN, 'createdb'), ['-h', '127.0.0.1', '-p', String(PG_PORT), '-U', 'proof', 'proof']);
    const DATABASE_URL = `postgres://proof@127.0.0.1:${PG_PORT}/proof`;
    const mig = spawnSync('node', [path.join(root, 'scripts', 'db-migrate.js')], { env: { ...process.env, DATABASE_URL }, encoding: 'utf8' });
    if (mig.status !== 0) throw new NotChecked(`migrations failed: ${(mig.stdout + mig.stderr).split('\n').slice(-3).join(' ').slice(0, 200)}`);

    const cliEnv = { ...process.env, STRIPE_API_KEY: stripeKey };
    const sec = spawnSync(stripeCli, ['listen', '--print-secret'], { env: cliEnv, encoding: 'utf8', timeout: 30000 });
    const whsec = (sec.stdout || '').trim();
    if (!/^whsec_/.test(whsec)) throw new NotChecked('stripe listen --print-secret gave no webhook secret (is the key a valid Sandbox key?)');
    const baseUrl = `http://127.0.0.1:${APP_PORT}`;
    const listen = spawn(stripeCli, ['listen', '--forward-to', `${baseUrl}/api/stripe-webhook`, '--events', 'checkout.session.completed,customer.subscription.updated,customer.subscription.deleted'], { env: cliEnv, stdio: 'ignore' });  // its output holds the webhook signing secret: never kept
    pids.push(() => listen.kill('SIGTERM'));

    // test-only capture mail provider (#11903): key e-mails land as JSON files in a per-run dir the spec reads; nothing is sent.
    const mailDir = fs.mkdtempSync(path.join(outDir, 'mail-capture-'));
    const env = { MAIL_PROVIDER: 'capture', GATETEST_MAIL_CAPTURE_DIR: mailDir, DATABASE_URL, SESSION_SECRET: sessionSecret, STRIPE_SECRET_KEY: stripeKey, STRIPE_WEBHOOK_SECRET: whsec, GATETEST_SALES_PAUSED: '0', NEXT_PUBLIC_BASE_URL: baseUrl };
    // detached: the app leads its own process group, so the whole group (npx wrapper, next, workers) is signalled by PID.
    const app = spawn('npx', ['next', 'dev', '--turbopack', '-p', String(APP_PORT), '-H', '127.0.0.1'], { cwd: path.join(root, 'website'), env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fs.openSync(path.join(outDir, 'app.log'), 'w'), 'inherit'] });
    pids.push(async () => {
      try { process.kill(-app.pid, 'SIGTERM'); } catch { /* error-ok: group already gone */ }
      for (let i = 0; i < 20 && !(await portFree(APP_PORT)); i++) await sleep(500);
      if (!(await portFree(APP_PORT))) {
        try { process.kill(-app.pid, 'SIGKILL'); } catch { /* error-ok: group already gone */ }
        for (let i = 0; i < 10 && !(await portFree(APP_PORT)); i++) await sleep(500);
      }
      if (!(await portFree(APP_PORT))) throw new Error(`port ${APP_PORT} is still in use after stopping the app`);
    });
    await waitFor(async () => (await fetch(`${baseUrl}/api/sales-status`)).ok, 180000, 'the app');
    return { env, baseUrl, stop };
  } catch (err) { await stop(); throw err; }
}

async function stopAll() {
  const fns = [...activeStops];
  activeStops.clear();
  await Promise.allSettled(fns.map((fn) => fn()));
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopAll().finally(() => process.exit(130));
  });
}

module.exports = { start, stopAll, NotChecked };
