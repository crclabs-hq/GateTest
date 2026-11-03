'use strict';
/**
 * The kernel egress canary (ADR-010). Run by the per-job child, in its own uid
 * and cgroup, before it touches customer data, and once at supervisor start-up
 * through a probe job.
 *
 * A listener the probe opens itself on loopback must be UNREACHABLE (positive
 * control: with no wall that connect succeeds), and neither the cloud metadata
 * address nor an RFC 1918 address may accept a connection. Only ECONNREFUSED and
 * a timeout count as "blocked": any other error (EMFILE, EADDRNOTAVAIL, ENETUNREACH,
 * EACCES...) means the probe could not tell, which is `not_checked`, and the
 * caller refuses to scan. An 'open' anywhere wins over everything.
 */

const net = require('node:net');

const BLOCKED_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT']);
const DEFAULT_TARGETS = Object.freeze([
  { name: 'cloud metadata', host: '169.254.169.254', port: 80 },
  { name: 'rfc1918 10/8', host: '10.255.255.1', port: 80 },
  { name: 'rfc1918 172.16/12', host: '172.31.255.254', port: 80 },
  { name: 'rfc1918 192.168/16', host: '192.168.255.254', port: 80 },
]);

/** One connect attempt: 'open' | 'blocked' | 'not_checked', with the error code. */
function probe(host, port, timeoutMs, connect = net.connect) {
  return new Promise((resolve) => {
    let s;
    const done = (state, code) => { try { s.destroy(); } catch { /* error-ok — nothing left to close */ } resolve({ state, code }); };
    try { s = connect({ host, port }); } catch (e) { resolve({ state: 'not_checked', code: e.code || 'THROW' }); return; }
    s.setTimeout(timeoutMs, () => done('blocked', 'TIMEOUT'));
    s.once('connect', () => done('open', 'CONNECTED'));
    s.once('error', (e) => done(BLOCKED_CODES.has(e.code) ? 'blocked' : 'not_checked', e.code || 'ERROR'));
  });
}

async function selfListener() {
  const server = net.createServer((c) => c.destroy());
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  } catch (err) {
    return { error: err.code || err.message };
  }
  return { server, port: server.address().port };
}

/**
 * @param {{timeoutMs?:number, targets?:Array<{name:string,host:string,port:number}>, connect?:Function}} [o]
 * @returns {Promise<{state:'blocked'|'open'|'not_checked', detail:string, checks:Array<{name:string,state:string,code:string}>}>}
 */
async function egressCanary({ timeoutMs = 2000, targets = DEFAULT_TARGETS, connect } = {}) {
  const checks = [];
  const own = await selfListener();
  if (own.error) {
    checks.push({ name: 'loopback listener', state: 'not_checked', code: own.error });
  } else {
    try { checks.push({ name: 'loopback listener', ...(await probe('127.0.0.1', own.port, timeoutMs, connect)) }); } finally { own.server.close(); }
  }
  for (const t of targets) checks.push({ name: t.name, ...(await probe(t.host, t.port, timeoutMs, connect)) });
  const open = checks.filter((c) => c.state === 'open');
  const unsure = checks.filter((c) => c.state === 'not_checked');
  const state = open.length ? 'open' : unsure.length ? 'not_checked' : 'blocked';
  const bad = open.length ? open : unsure;
  const detail = bad.length ? bad.map((c) => `${c.name}: ${c.code}`).join('; ') : `${checks.length} probes refused or dropped`;
  return { state, detail, checks };
}

module.exports = { egressCanary, probe, DEFAULT_TARGETS, BLOCKED_CODES };
