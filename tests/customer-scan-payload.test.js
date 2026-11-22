'use strict';

// The one serializer every customer-facing scan/module payload passes through (website/app/lib/customer-scan-payload.js),
// and the boundary tests: a module's crash/skip text, a tokenless auth failure, a DB-unavailable usage call and a
// refused host leave as authored sentences only. Secret-shaped inputs are assembled at run time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { customerModule, customerModules } = require('../website/app/lib/customer-scan-payload');
const { redactScanResult } = require('../lib/scan-redaction');
const { redactForLog, describeConnectionError, publicError } = require('../website/app/lib/api-error');
const copy = require('../website/app/lib/not-checked-copy');

const J = (...p) => p.join('');
const SCANDIR = "ENOENT: no such file or directory, scandir '/var/lib/gatetest/scan-work/abc'";
const RAW = /ENOENT|\/var\/lib|\/tmp\/|scandir|ECONNREFUSED|GITHUB_TOKEN|MERJAX_API_TOKEN|GLUECRON_API_TOKEN|DATABASE_URL|playwright|npx |npm install|\.cache/i;

function quiet(fn) {
  const orig = console.error; const lines = [];
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { return { value: fn(), lines }; } finally { console.error = orig; }
}

test('a crashed module: crashed, skipped and details leave as authored sentences; unknown keys are dropped', () => {
  const { value, lines } = quiet(() => customerModule({
    name: 'syntax', status: 'skipped', checks: 0, issues: 0, duration: 4,
    crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}`,
    details: ['[error] Unexpected token (src/a.js:3)', 'Module error: boom at /opt/x.js:9', SCANDIR],
    error: 'ECONNREFUSED 127.0.0.1:5432', reason: 'x', hint: 'y', message: 'z', costUsd: 1.5, tokensIn: 9, secretKey: 'k',
    findings: [{ rule: 'r', severity: 'error', message: 'A finding', file: 'src/a.js', line: 3, fix: 'internal', cost: 1 }],
  }));
  assert.doesNotMatch(JSON.stringify(value), RAW);
  assert.deepEqual(Object.keys(value).sort(), ['checks', 'crashed', 'details', 'duration', 'findings', 'issues', 'name', 'skipped', 'status']);
  assert.equal(value.details[0], '[error] Unexpected token (src/a.js:3)', 'a finding line passes');
  assert.equal(value.details[1], 'could not complete on this scan');
  assert.deepEqual(Object.keys(value.findings[0]).sort(), ['file', 'line', 'message', 'rule', 'severity']);
  assert.ok(lines.some((l) => /scandir/.test(l)), 'the raw text went to the operator log');
});
test('a skipped module keeps an authored skip sentence and maps a browser-install instruction', () => {
  const { value } = quiet(() => [
    customerModule({ name: 'bundleSize', status: 'skipped', skipped: 'no package.json at repo root' }),
    customerModule({ name: 'explorer', status: 'skipped', skipped: 'Skipped autonomous exploration — this scanner has no browser installed. To enable it locally: npm install playwright && npx playwright install chromium' }),
  ]);
  assert.equal(value[0].skipped, 'no package.json at repo root');
  assert.equal(value[1].skipped, 'browser checks did not run on this scan');
  assert.doesNotMatch(JSON.stringify(value), RAW);
});
test('redactScanResult is the boundary: paid and unpaid modules both come out serialized', () => {
  const result = { totalIssues: 1, modules: [
    { name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}`, secret: 'x' },
    { name: 'secrets', status: 'failed', checks: 1, issues: 1, crashed: SCANDIR, details: ['[error] a (b.js:1)'] },
  ] };
  const { value } = quiet(() => redactScanResult({ result, paidTier: 'quick', tierModules: ['syntax'] }));
  assert.doesNotMatch(JSON.stringify(value.modules), RAW);
  assert.equal(value.modules[0].secret, undefined);
  assert.equal(value.modules[1].redacted, true);
  assert.deepEqual(value.modules[1].details, []);
});
test('a stored row (written before the serializer) is covered on read', () => {
  const { value } = quiet(() => customerModules([{ name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}` }, null, 'x']));
  assert.doesNotMatch(JSON.stringify(value), RAW);
  assert.equal(value.length, 3);
});
test('every route that returns `modules` serializes them (the named emitters)', () => {
  const web = path.join(__dirname, '../website/app');
  for (const [file, pat] of [
    ['api/scan/status/route.ts', /modules: customerModules\(modules\)/],
    ['api/v1/scan/route.ts', /modules: customerModules\(result\.modules\)/],
    ['api/playground/scan/route.ts', /modules:\s+customerModules\(result\.modules\)/],
    ['api/playground/scan/stream/route.ts', /modules: customerModules\(modules\)/],
  ]) assert.match(fs.readFileSync(path.join(web, file), 'utf8'), pat, file);
  assert.match(fs.readFileSync(path.join(__dirname, '../lib/scan-redaction.js'), 'utf8'), /customerModule\(mod\)/);
});

test('the scan/run access failure and the usage ledger answer authored sentences; the refused host is a class', () => {
  const run = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/run/route.ts'), 'utf8');
  assert.match(run, /We could not read \$\{owner\}\/\$\{repo\}\. If it is private, install the app or check access\./);
  assert.doesNotMatch(run, /Cannot access \$\{owner\}\/\$\{repo\}\$\{auth\.error/);
  const ledger = require('../website/app/lib/usage-ledger');
  assert.equal(typeof ledger, 'object');
  const src = fs.readFileSync(path.join(__dirname, '../website/app/lib/usage-ledger.js'), 'utf8');
  assert.doesNotMatch(src, /error: err && err\.message \? err\.message/);
  assert.match(src, /publicError\(err, 'database_unavailable', 'usage ledger'\)/);
  for (const [code, want] of [['ECONNREFUSED', 'the host refused the connection'], ['ENOTFOUND', 'the name did not resolve'], ['ETIMEDOUT', 'timed out'], ['CERT_HAS_EXPIRED', 'TLS handshake failed'], ['EWHATEVER', 'the connection failed']]) {
    assert.equal(describeConnectionError({ code, message: `connect ${code} 10.0.0.5:443` }), want, code);
  }
  const route = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/server/route.ts'), 'utf8');
  assert.doesNotMatch(route, /details\.push\(`error: \$\{e\.message\}`\)/);
  assert.match(route, /describeConnectionError\(e\)/);
});
test('the network emitters map the engine reason: scan-stream-events and the not-checked lists', () => {
  const { buildModuleEndEvent } = require('../website/app/lib/scan-stream-events');
  const ev = buildModuleEndEvent({ module: 'crossBrowser', checks: [{ name: 'x', passed: false, notChecked: true, message: 'No browser engine could be launched. Run: npx playwright install chromium; npm install playwright' }] });
  assert.doesNotMatch(JSON.stringify(ev), RAW);
  assert.equal(ev.reason, 'browser checks did not run on this scan');
  const list = copy.customerNotCheckedList([{ module: 'explorer', reason: 'npm install playwright && npx playwright install chromium' }]);
  assert.doesNotMatch(JSON.stringify(list), RAW);
  assert.equal(copy.customerModuleChecks([{ module: 'm', status: 'not-checked', reason: 'npx playwright install' }])[0].reason, 'browser checks did not run on this scan');
});

test('redactForLog masks the forms the reviewer listed (assembled at run time)', () => {
  const cases = [
    [J('sk', '-ant-', 'api03-abcdefghijklmnop'), 'api03-abcdefghijklmnop'],
    [J('whsec', '_', 'abcdefgh12345678'), 'abcdefgh12345678'],
    ['Cookie: session=abc123; other=zzz', 'abc123'],
    ['Set-Cookie: sid=abcdef; HttpOnly', 'abcdef'],
    [J('-----BEGIN RSA PRIVATE', ' KEY-----\nMIIabcdef\n-----END RSA PRIVATE', ' KEY-----'), 'MIIabcdef'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['secret_key_base=abcdef0123456789', 'abcdef0123456789'],
    ['Bearer ab12', 'ab12'],
    ['Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
  ];
  for (const [input, secret] of cases) assert.ok(!redactForLog(input).includes(secret), `${input.slice(0, 20)} leaked`);
  assert.match(redactForLog('connect to db.internal failed'), /db\.internal/, 'a non-secret passes');
  const { lines } = quiet(() => publicError(new Error(J('failed ', 'Authorization: Bearer ', 'abcdefghijklmnop')), 'scan_failed', 't'));
  assert.doesNotMatch(lines.join(' '), /abcdefghijklmnop/);
});

test('mapper slots: a summary tail passes only as the authored numeric cut forms; the standalone sentence has a subject', () => {
  assert.equal(copy.customerScanSummary('12 modules, 0 issues — Not checked: ECONNREFUSED 127.0.0.1:5432'), '12 modules, 0 issues');
  assert.equal(copy.customerScanSummary('4 modules, 1 issue — ◐ Partial: DATABASE_URL=postgres://u:p@h/db is unset'), '4 modules, 1 issue');
  const cut = '◐ Partial: 2 of 20 modules ran and none blocked; 18 never started before the 60s budget ran out — this is not a pass.';
  assert.equal(copy.customerScanSummary(`20 modules, 3 issues — ${cut}`), `20 modules, 3 issues — ${cut}`);
  assert.equal(copy.customerScanSummary('boom /var/x'), 'This scan could not complete.');
  assert.equal(copy.customerFailure('connect ECONNREFUSED 10.0.0.5'), 'This scan could not complete.');
  assert.match(copy.FAILED_SENTENCE, /^[A-Z].*\.$/);
});
test('fix errors: a path that looks like an @mention or climbs is refused or code-spanned in Markdown', () => {
  assert.equal(copy.customerFixError('Skipped @everyone/x.js: file too large', { markdown: true }), 'Skipped `@everyone/x.js`: file too large');
  assert.equal(copy.customerFixError('Skipped a/../b.js: file too large'), 'could not complete on this scan');
  assert.equal(copy.customerFixError('Skipped src/a.js: file too large'), 'Skipped src/a.js: file too large');
  const { composePrBody } = require('../website/app/lib/pr-composer');
  const body = composePrBody({ fixes: [], errors: ['Skipped @everyone/x.js: file too large'], repoUrl: 'https://github.com/o/r', tier: 'scan_fix' });
  assert.match(body, /`@everyone\/x\.js`/);
});

// ── forty hostile inputs through every mapper: nothing raw comes out ──────────────────────────────────────────────
const HOSTILE = [
  '/var/lib/gatetest/unit-env/platform.env', 'ECONNREFUSED 127.0.0.1:5432', 'password authentication failed for user "gatetest"',
  'Error: boom\n    at foo (/opt/gatetest/website/x.js:1:2)', 'DATABASE_URL=postgres://gatetest:hunter2@127.0.0.1/db',
  J('sk_live_', 'abcdefghijklmnop1234'), 'x'.repeat(60), 'cannot access /etc/passwd', '@everyone look <script>alert(1)</script>',
  'No GitHub token configured (GITHUB_TOKEN)', 'MERJAX_API_TOKEN is not set', 'GLUECRON_API_TOKEN missing', 'getaddrinfo ENOTFOUND db.internal',
  'connect ECONNREFUSED 169.254.169.254:80', 'relation "users" does not exist', 'SELECT * FROM users WHERE id = 1', 'read ENOENT ~/.config/foo',
  'could not open C:/Users/bob/x', 'failed at line 42 in src/modules/foo.js', 'localhost:3000 refused', J('Bearer ', 'abcdefghijklmnop'),
  J('Authorization: Basic ', 'dXNlcjpwYXNz'), 'Cookie: session=abc123', J('-----BEGIN PRIVATE', ' KEY-----\nMIIabc\n-----END PRIVATE', ' KEY-----'),
  'secret_key_base=abcdef0123456789', 'npm install playwright && npx playwright install chromium', '╔═══╗ Looks like Playwright was just installed ║ <3 Playwright Team',
  "scandir '/var/lib/gatetest/scan-work/abc'", 'TypeError: Cannot read properties of undefined (reading \'x\')', 'at Object.<anonymous> (/srv/app/index.js:3:9)',
  'https://user:pass@host.example/path returned 500', '../../etc/shadow', 'a/../../b', '~/secrets', 'C:\\Windows\\system32', 'node_modules/.cache/x',
  J('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'), J('whsec_', 'abcdefgh12345678'), J('sk-ant-', 'api03-abcdefghijklmnop'), '<img src=x onerror=alert(1)>', '\u0000\u001b[31mred',
];
const LEAK = /\/var\/|\/opt\/|\/etc\/|\/srv\/|~\/|[A-Z]:[\\/]|node_modules|\.\.\/|ECONN|ENOENT|ENOTFOUND|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|GITHUB_TOKEN|MERJAX_API|GLUECRON_API|DATABASE_URL|hunter2|abc123|dXNlcjpwYXNz|MIIabc|abcdef0123456789|playwright|npx |npm install|sk_live|ghp_|whsec_|sk-ant|<script|onerror|\u001b|password authentication|relation "|SELECT |getaddrinfo|at Object|TypeError|localhost|user:pass|@everyone/i;

// Detail lines and finding messages are NOT in this sweep: they are product content about the customer's code and pass by
// provenance (see the detail-line tests below), so an env-var name, an address or a path in one is the customer's own.
test('forty hostile inputs through every mapper: nothing raw comes out', () => {
  assert.ok(HOSTILE.length >= 40);
  const mappers = {
    customerReason: (x) => copy.customerReason(x), customerReasonFailed: (x) => copy.customerReason(x, 'm', 'failed'),
    customerScanSummary: (x) => copy.customerScanSummary(x), customerFailure: (x) => copy.customerFailure(x),
    customerFixError: (x) => copy.customerFixError(`Skipped src/a.js: ${x}`, { markdown: true }),
    customerFixErrorWhole: (x) => copy.customerFixError(x), customerRootCause: (x) => copy.customerRootCause({ why: x, class: 'k' }).why,
    customerScanError: (x) => copy.customerScanError(x), customerCoverageReason: (x) => copy.customerCoverageReason(x),
    customerApiError: (x) => require('../website/app/lib/api-error').customerApiError({ error: x }, 'fallback sentence'),
    moduleSkipped: (x) => customerModule({ name: 'm', skipped: x }).skipped, moduleCrashed: (x) => customerModule({ name: 'm', crashed: x }).crashed,
    moduleNotChecked: (x) => customerModule({ name: 'm', notChecked: x }).notChecked,
    notCheckedList: (x) => copy.customerNotCheckedList([{ module: 'm', reason: x }])[0].reason,
  };
  const { value: bad } = quiet(() => {
    const out = [];
    for (const [name, fn] of Object.entries(mappers)) for (const h of HOSTILE) {
      const got = String(fn(h));
      if (LEAK.test(got)) out.push(`${name}(${JSON.stringify(h).slice(0, 40)}) => ${got.slice(0, 80)}`);
    }
    return out;
  });
  assert.deepEqual(bad, []);
});

// ── sixth review: detail-line leak test, work-dir relativising, authored hints, throwing getters, wp, status fallback, MCP ──
const WORK = '/var/lib/gatetest/scan-work/abc123';
const INTERNAL_DETAILS = [
  `[error] ENOENT: no such file or directory, open '/var/lib/gatetest/unit-env/platform.env'`, '[error] boom\n    at run (/opt/gatetest/website/x.js:9:3)',
  '[error] node:internal/modules/cjs/loader failed', 'src/a.js: see /opt/gatetest/website/app/x.ts', 'Module error: connect ECONNREFUSED 127.0.0.1:5432', 'Module failed: x',
];
const REAL_SENTENCES = [
  '[error] Hardcoded API key in source (src/config.js:12)', '[warning] Missing CSP header', 'src/a.js:3: console.log left in code', 'package.json: invalid JSON — cannot inspect dependencies',
  '[error] process.env.DATABASE_URL is read but not documented (src/db.js:4)', '[warning] Hardcoded localhost URL http://localhost:3000/api (src/client.js:8)',
  '[error] SQL injection: user input concatenated into a query at src/inject.js:3', '[error] GITHUB_TOKEN is exposed to pull_request workflows (.github/workflows/ci.yml:9)',
  '[warning] Dockerfile writes to /var/lib/apt without cleanup (Dockerfile:5)', '[error] connect ECONNREFUSED 127.0.0.1:5432 is hard-coded in src/pool.js:2', '[error] TypeError: x is not a function is thrown in src/a.js:7 unguarded',
  '[warning] Default route binds 0.0.0.0:8080 (src/server.js:11)', '[error] CVE-2021-3749: axios <0.21.2 is vulnerable to ReDoS (package.json:14)',
  '[warning] Absolute path /usr/local/bin/node assumed in scripts/run.sh:2', '[info] Deploy readiness: 🚀 missing health endpoint',
];
test('a detail line passes unchanged unless it carries one of OUR internals signatures (provenance, not content)', () => {
  const { value } = quiet(() => INTERNAL_DETAILS.map((d) => copy.customerDetail(d)));
  for (const [i, v] of value.entries()) assert.equal(v, 'could not complete on this scan', INTERNAL_DETAILS[i]);
  for (const ok of REAL_SENTENCES) assert.equal(copy.customerDetail(ok), ok, ok);
  assert.equal(copy.customerDetail('[error] Hardcoded key in /tmp/gatetest-scan-Ab12Cd/src/b.js:3'), '[error] Hardcoded key in src/b.js:3', 'exactly the workspace root comes off');
  assert.equal(copy.customerDetail('src/scan-work/x/y.js: bad', '/tmp/gatetest-scan-Ab12Cd'), 'src/scan-work/x/y.js: bad', 'a customer directory named scan-work is not touched');
  assert.equal(copy.customerDetail('/tmp/gatetest-scan-Ab12Cd/src/a.js: bad', '/tmp/gatetest-scan-Ab12Cd'), 'src/a.js: bad', 'the first repo directory is kept');
  assert.equal(copy.customerDetail('/private/tmp/gatetest-scan-Ab12Cd/src/a.js: bad', '/tmp/gatetest-scan-Ab12Cd'), 'src/a.js: bad', 'the /private realpath twin');
  assert.equal(copy.customerDetail('clone failed: https://x-access-token:abc123@git.example/o/r.git'), 'clone failed: https://[redacted]@git.example/o/r.git', 'a token URL is masked, not blanked');
});
test('a finding message passes unchanged except the workspace prefix; a finding with our internals is withheld; a `diagnostic` key is dropped', () => {
  const { value } = quiet(() => customerModule({
    name: 'security', status: 'failed', checks: 1, issues: 3, upgradeHint: 'Set GITHUB_TOKEN and retry', diagnostic: 'raw ECONNREFUSED 10.0.0.5',
    findings: [
      { rule: 'r', severity: 'error', message: 'Reads /tmp/gatetest-scan-Ab12Cd/src/c.js unsafely; GITHUB_TOKEN at 127.0.0.1', file: '/tmp/gatetest-scan-Ab12Cd/src/c.js', line: 4, diagnostic: 'raw boom' },
      { rule: 'r', severity: 'error', message: 'failed\n    at x (/opt/gatetest/a.js:1:2)', file: 'a.js', line: 1 },
    ],
  }));
  assert.equal(value.findings[0].file, 'src/c.js');
  assert.equal(value.findings[0].message, 'Reads src/c.js unsafely; GITHUB_TOKEN at 127.0.0.1');
  assert.equal(value.findings[1].message, "This finding's text could not be shown.");
  assert.equal(value.upgradeHint, undefined);
  assert.ok(!('diagnostic' in value) && !('diagnostic' in value.findings[0]), 'diagnostic is dropped');
  assert.doesNotMatch(JSON.stringify(value), /raw boom|ECONNREFUSED/);
  assert.equal(customerModule({ name: 'x', upgradeHint: "Upgrade to Full Scan to see and fix this module's findings." }).upgradeHint, "Upgrade to Full Scan to see and fix this module's findings.");
  assert.equal(copy.relativiseWorkPaths('/tmp/gatetest-scan-Ab12Cd/src/a.js and /tmp/gatetest-scan-Ab12Cd/lib/b.js'), 'src/a.js and lib/b.js');
  assert.equal(customerModules([{ name: 'm', findings: [{ message: 'at /srv/ws/src/a.js', file: '/srv/ws/src/a.js' }] }], { workspaceRoot: '/srv/ws' })[0].findings[0].file, 'src/a.js', 'the real root passed explicitly');
});
test('a throwing getter on one module does not take the response down', () => {
  const bad = { status: 'passed' }; Object.defineProperty(bad, 'name', { get() { throw new Error('boom /var/x'); } });
  const worse = { name: 'ok' }; Object.defineProperty(worse, 'details', { get() { throw new Error('boom /var/y'); } });
  const { value, lines } = quiet(() => customerModules([bad, { name: 'fine', status: 'passed', checks: 1, issues: 0 }, worse]));
  assert.equal(value.length, 3);
  assert.equal(value[1].name, 'fine');
  assert.equal(value[0].crashed, 'could not complete on this scan');
  assert.equal(value[2].name, 'ok');
  assert.equal(value[2].crashed, 'could not complete on this scan');
  assert.doesNotMatch(JSON.stringify(value), /boom|\/var/);
  assert.ok(lines.some((l) => /boom/.test(l)), 'the raw message went to the log');
});
test('the wp not-checked list carries authored sentences; the runner error goes to the log', () => {
  const { deriveWpCoverage } = require('../website/app/wp/wp-scan-state');
  const { value, lines } = quiet(() => deriveWpCoverage({ results: [{ module: 'wpAdmin', checks: [] }], notCheckedModules: [{ module: 'wpVersion', error: `ENOENT: no such file or directory, open '${WORK}/x'` }] }));
  assert.doesNotMatch(JSON.stringify(value), /ENOENT|\/var\/lib/);
  assert.equal(value.notChecked.find((n) => n.module === 'wpVersion').reason, 'the check failed to finish');
  assert.ok(lines.some((l) => /ENOENT/.test(l)));
});
test('the payment-metadata scan error is written as an authored sentence and read through customerFailure', () => {
  const exec = fs.readFileSync(path.join(__dirname, '../website/app/lib/scan-executor.ts'), 'utf8');
  assert.match(exec, /metadata\[scan_error\]", customerFailure\(result\.error\)/);
  assert.doesNotMatch(exec, /Scan crashed: \$\{\(err as Error\)\.message\}/);
  const status = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/status/route.ts'), 'utf8');
  assert.match(status, /customerFailure\(piMeta\.scan_error\)/);
  assert.equal(copy.customerFailure('Scan crashed: ECONNREFUSED 10.0.0.5 at /var/x'), 'This scan could not complete.');
});
test('the hosted MCP endpoint: engine down and a throwing tool answer authored text; a hosted report goes through the serializer', async () => {
  const { createMcpCore } = require('../website/app/lib/mcp-remote-core.cjs');
  const down = createMcpCore({ apiBase: 'https://gt.example', fetchImpl: async () => { throw Object.assign(new Error(`connect ECONNREFUSED 10.0.0.5:443 at ${WORK}/x.js`), { code: 'ECONNREFUSED' }); } });
  const { value } = await (async () => { const orig = console.error; console.error = () => {}; try { return { value: [
    await down.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_health', arguments: {} } }, { headers: {} }),
    await down.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scan_url', arguments: { url: 'https://example.com' } } }, { headers: {} }),
  ] }; } finally { console.error = orig; } })();
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /ECONNREFUSED|10\.0\.0\.5|\/var\/lib|scan-work/);
  assert.match(text, /unreachable/);
  assert.match(text, /scan_url failed: the tool did not complete/);
  const src = fs.readFileSync(path.join(__dirname, '../website/app/lib/mcp-remote-core.cjs'), 'utf8');
  assert.match(src, /closedBody\(last\.data\)/);
});
test('redactForLog: bare gtmcp_ and npm_ tokens and a password with a space (assembled at run time)', () => {
  const gt = J('gtmcp', '_', 'abcdef0123456789abcdef'); const npm = J('npm', '_', 'abcdefghijklmnopqrstuvwxyz0123');
  const out = redactForLog(`key ${gt} and ${npm} and ${J('post', 'gres')}://user:my pass word@db.internal/x`);
  for (const secret of [gt, npm, 'my pass word']) assert.ok(!out.includes(secret), `${secret.slice(0, 8)} leaked`);
  assert.match(out, /db\.internal/);
});

// ── seventh review: real finding sentences from the engine (axios, healthchecks, gotify-server, the fixture) pass verbatim ──
test('real finding sentences that name env vars, localhost, addresses, CVEs and absolute paths pass through unchanged', () => {
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-finding-sentences.json'), 'utf8'));
  assert.ok(real.length >= 18);
  const out = customerModules(real.map((r) => ({ name: r.module, status: 'failed', checks: 1, issues: 1, details: [`[warning] ${r.message}`], findings: [{ rule: 'x', severity: 'warning', message: r.message, file: 'a.js', line: 1 }] })));
  real.forEach((r, i) => {
    assert.equal(out[i].findings[0].message, r.message.slice(0, 400), r.message);
    assert.equal(out[i].details[0], `[warning] ${r.message}`, r.message);
  });
});
test('a diagnostic key on a module or a finding is dropped to the operator log, never serialized', () => {
  const { value, lines } = quiet(() => customerModule({ name: 'agentic', diagnostic: 'ENOENT /var/x', findings: [{ message: 'ok', diagnostic: 'raw provider text' }] }));
  assert.ok(!JSON.stringify(value).includes('ENOENT') && !JSON.stringify(value).includes('raw provider'));
  assert.ok(lines.some((l) => /ENOENT/.test(l)), 'the raw text went to the log');
});

test('hosted MCP: a failed hosted call prints a code sentence or HTTP status, never the body\'s error; get_report and fix_issue print a closed body', async () => {
  const { createMcpCore } = require('../website/app/lib/mcp-remote-core.cjs');
  const RAW = 'connect ECONNREFUSED 10.0.0.5:5432 /var/lib/gatetest/x';
  const body = (status, data) => async (url) => (String(url).includes('/api/mcp/validate') ? { ok: true, status: 200, json: async () => ({ valid: true }) } : { ok: status === 200, status, text: async () => JSON.stringify(data) });
  const call = async (name, args, fetchImpl) => {
    const core = createMcpCore({ apiBase: 'https://gt.example', fetchImpl });
    const orig = console.error; console.error = () => {};
    try { return JSON.stringify(await core.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { headers: { authorization: 'Bearer ' + J('gtmcp', '_', 'a'.repeat(64)) } })); } finally { console.error = orig; }
  };
  for (const t of ['scan_url', 'scan_repo']) {
    const out = await call(t, { url: 'https://example.com', repoUrl: 'https://github.com/o/r' }, body(500, { error: RAW }));
    assert.doesNotMatch(out, /ECONNREFUSED|10\.0\.0\.5|\/var\/lib/); assert.match(out, /HTTP 500/);
  }
  const coded = await call('scan_url', { url: 'https://example.com' }, body(503, { error: RAW, code: 'server_error' }));
  assert.doesNotMatch(coded, /ECONNREFUSED/);
  const fix = await call('fix_issue', { repoUrl: 'https://github.com/o/r', file: 'a.js', issue: 'x' }, body(200, { prUrl: 'https://github.com/o/r/pull/1', debug: RAW, trace: 'at x (/opt/gatetest/a.js:1:2)' }));
  assert.match(fix, /pull\/1/); assert.doesNotMatch(fix, /ECONNREFUSED|opt\/gatetest|debug|trace/);
});
