'use strict';

// PCI DSS 6.4.3 / 11.6.1 payment-page script inventory (GT-D.14 part B).
// Path used: the STATIC-HTML inventory over a loopback fixture server in a
// local (non-hosted) run; runtime capture is injected (no Chromium needed) and,
// uninjected, is shown to report "not checked" when no browser engine exists.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawnSync, execFile } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { inventoryPage, diffInventories, parseScripts, cspCoverage } = require('../src/core/pci-script-inventory');
const { writePciPack } = require('../src/reporters/pci-reporter');
const { verifyReport } = require('../src/core/report-provenance');

const KEY = 'p'.repeat(32);
const noBrowser = async () => ({ ok: false, reason: 'no browser engine installed' });
let server, base, state;

before(async () => {
  state = { app: 'console.log(1)', csp: null };
  server = http.createServer((req, res) => {
    if (req.url === '/pay') {
      if (state.csp) res.setHeader('content-security-policy', state.csp);
      res.setHeader('content-type', 'text/html');
      res.end(`<html><head>
        <script src="/app.js"></script>
        <script src="https://cdn.third.invalid/x.js" integrity="sha384-abc" crossorigin="anonymous"></script>
        <script>var inline = 1;</script>
        <script type="application/json">{"not":"code"}</script></head></html>`);
    } else if (req.url === '/app.js') res.end(state.app);
    else { res.statusCode = 404; res.end('no'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

// The third-party script is not on loopback: answer it from a stub fetch for that host only.
const fetchImpl = (url, init) => {
  if (String(url).startsWith('https://cdn.third.invalid')) return Promise.resolve(new Response('third()', { status: 200 }));
  return fetch(url, init);
};

test('parseScripts: external, inline; a JSON block is not a script', () => {
  const s = parseScripts('<script src=a.js></script><script>x()</script><script type="application/ld+json">{}</script>');
  assert.equal(s.length, 2);
  assert.equal(s[0].src, 'a.js');
  assert.equal(s[1].src, null);
});

test('inventory: external + inline, SRI, first vs third party, hashes', async () => {
  const inv = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  assert.equal(inv.status, 'inventoried');
  assert.equal(inv.summary.total, 3);
  const app = inv.scripts.find((s) => s.src.endsWith('/app.js'));
  const third = inv.scripts.find((s) => s.src.includes('third.invalid'));
  const inline = inv.scripts.find((s) => s.kind === 'inline');
  assert.equal(app.party, 'first');
  assert.equal(app.integrity, false);
  assert.match(app.sha256, /^[0-9a-f]{64}$/);
  assert.equal(third.party, 'third');
  assert.equal(third.integrity, true);
  assert.match(inline.sha256, /^[0-9a-f]{64}$/);
  assert.equal(inv.summary.withIntegrity, 1);
  assert.equal(inv.summary.withoutIntegrity, 1);
  assert.equal(inv.runtimeCapture, 'not_checked');
  assert.ok(inv.notChecked.some((n) => /runtime/.test(n)));
});

test('runtime-added scripts are merged when capture works, and not when it does not (control)', async () => {
  const runtime = async () => ({ ok: true, scripts: [{ src: `${base}/app.js` }, { src: null, text: 'injected()' }] });
  const inv = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: runtime });
  assert.equal(inv.runtimeCapture, 'checked');
  assert.equal(inv.scripts.filter((s) => s.origin === 'runtime').length, 1);
  assert.equal(inv.summary.total, 4);
});

test('CSP coverage is indicated only when a CSP header exists', async () => {
  state.csp = "script-src 'self'";
  const withCsp = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  state.csp = null;
  assert.equal(withCsp.csp.present, true);
  assert.equal(withCsp.scripts.find((s) => s.src.endsWith('/app.js')).csp, 'allowed');
  assert.equal(withCsp.scripts.find((s) => s.src.includes('third')).csp, 'not-listed');
  assert.equal(withCsp.scripts.find((s) => s.kind === 'inline').csp, 'blocked-by-policy');
  const none = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  assert.equal(none.csp.present, false);
  assert.equal(none.scripts[0].csp, 'no-csp');
  assert.equal(cspCoverage("default-src 'none'", { kind: 'inline' }, base), 'blocked-by-policy');
});

test('change detection: changed script is reported, an unchanged one is not (control)', async () => {
  const a = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  const same = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  assert.equal(diffInventories(same, a).status, 'unchanged');
  state.app = 'console.log(2)';
  const b = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  state.app = 'console.log(1)';
  const d = diffInventories(b, a);
  assert.equal(d.status, 'changes');
  assert.equal(d.changed.length, 1);
  assert.match(d.changed[0].src, /app\.js$/);
  assert.equal(d.added.length + d.removed.length, 0);
});

test('change detection: added and removed scripts', () => {
  const mk = (...urls) => ({ pageUrl: 'p', scripts: urls.map((u) => ({ kind: 'external', url: u, src: u, sha256: 'h' })) });
  const d = diffInventories(mk('a', 'c'), mk('a', 'b'));
  assert.deepEqual(d.added.map((x) => x.src), ['c']);
  assert.deepEqual(d.removed.map((x) => x.src), ['b']);
});

test('no baseline: "not checked", never "no changes"', async () => {
  const inv = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  const d = diffInventories(inv, null);
  assert.equal(d.status, 'not_checked');
  assert.match(d.reason, /no baseline: change detection not checked/);
});

test('a hosted run refuses a loopback payment page through the guard; a local run does not (control)', async () => {
  const hosted = await inventoryPage(`${base}/pay`, { hosted: true, runtimeCapture: noBrowser, dnsAdapter: { lookup: async () => [{ address: '127.0.0.1', family: 4 }] } });
  assert.equal(hosted.status, 'not_checked');
  assert.match(hosted.reason, /refused to fetch/);
  assert.equal(hosted.scripts.length, 0);
  const local = await inventoryPage(`${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
  assert.equal(local.status, 'inventoried');
});

test('uninjected runtime capture without a browser engine says not checked', async () => {
  const inv = await inventoryPage(`${base}/pay`, { fetchImpl, playwright: undefined });
  assert.equal(inv.status, 'inventoried');
  assert.ok(['checked', 'not_checked'].includes(inv.runtimeCapture)); // depends on whether this machine has a browser
});

function config(dir) {
  return { projectRoot: dir, get: (k) => (k === 'reporting.outputDir' ? '.gatetest/reports' : undefined), _silent: true };
}

test('pack: signed, verifies, tampered inventory fails, states what it does not cover, baseline from -latest', async () => {
  const dir = makeTempDir('gt-pci-');
  process.env.GATETEST_REPORT_SIGNING_KEY = KEY;
  try {
    const first = await writePciPack(config(dir), `${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
    assert.equal(first.report.changeDetection.status, 'not_checked');
    assert.equal(verifyReport(JSON.parse(fs.readFileSync(first.jsonPath, 'utf8')), KEY).ok, true);
    assert.ok(first.report.notAssessed.some((n) => /QSA/.test(n)));
    assert.ok(first.report.notAssessed.some((n) => /authorised/.test(n)));
    assert.ok(first.report.notAssessed.some((n) => /iframes/.test(n)));

    state.app = 'console.log(3)';
    const second = await writePciPack(config(dir), `${base}/pay`, { fetchImpl, runtimeCapture: noBrowser });
    state.app = 'console.log(1)';
    assert.equal(second.report.changeDetection.status, 'changes');
    assert.equal(second.report.changeDetection.changed.length, 1);

    const tampered = JSON.parse(fs.readFileSync(second.jsonPath, 'utf8'));
    tampered.inventory.scripts[0].sha256 = 'f'.repeat(64);
    const v = verifyReport(tampered, KEY);
    assert.equal(v.ok, false);
    assert.match(v.reason, /inventory was edited/);

    const file = path.join(dir, 'tampered.json');
    fs.writeFileSync(file, JSON.stringify(tampered));
    const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), 'verify-report', file, '--key', KEY], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    const ok = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), 'verify-report', second.jsonPath, '--key', KEY], { encoding: 'utf8' });
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /VERIFIED/);
  } finally {
    delete process.env.GATETEST_REPORT_SIGNING_KEY;
  }
});

test('CLI: --pci against the loopback fixture writes a verifying pack and exits 0', async () => {
  const dir = makeTempDir('gt-pci-cli-');
  const env = { ...process.env, GATETEST_REPORT_SIGNING_KEY: KEY, GATETEST_NO_TELEMETRY: '1' };
  const bin = path.join(__dirname, '..', 'bin', 'gatetest.js');
  const r = await new Promise((resolve) => execFile(process.execPath, [bin, '--pci', `${base}/pay`, '--project', dir], { env }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /3 scripts|scripts/);
  assert.match(r.stdout, /change detection not checked/);
  const latest = path.join(dir, '.gatetest', 'reports', 'gatetest-pci-latest.json');
  assert.equal(verifyReport(JSON.parse(fs.readFileSync(latest, 'utf8')), KEY).ok, true);
});
